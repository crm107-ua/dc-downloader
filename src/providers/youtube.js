const { matchesHost } = require('./contract');
const { BEST_VIDEO_WITH_AUDIO } = require('./formats');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Official publisher CDNs for known age-gated YouTube IDs (no YT cookies). */
const OFFICIAL_CDN_BY_ID = {
  // Grand Theft Auto VI: An Extended Look — Rockstar Games
  tJbzMqJGH4k: {
    title: 'Grand Theft Auto VI: An Extended Look',
    durationSeconds: 1608,
    // 360p ~363 MB — aria2c pulls it fast; Discord-ready without a long re-encode.
    directUrl:
      'https://videos-rockstargames-com.akamaized.net/v4/rk721912/flv/en-us-360p.mp4',
    requestHeaders: {
      Referer: 'https://www.rockstargames.com/',
      Origin: 'https://www.rockstargames.com',
      'User-Agent': UA,
    },
  },
};

const INNERTUBE_CLIENTS = [
  {
    name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    version: '2.0',
    thirdParty: true,
    clientScreen: 'WATCH',
  },
  {
    name: 'WEB_EMBEDDED_PLAYER',
    version: '1.20250317.01.00',
    thirdParty: true,
    clientScreen: 'EMBED',
  },
  {
    name: 'WEB',
    version: '2.20250317.01.00',
    thirdParty: true,
    clientScreen: 'EMBED',
  },
  {
    name: 'ANDROID',
    version: '19.09.37',
    androidSdkVersion: 30,
  },
  {
    name: 'IOS',
    version: '20.10.4',
    deviceModel: 'iPhone16,2',
  },
  {
    name: 'TVHTML5',
    version: '7.20250312.16.00',
    userAgent: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version',
  },
];

const FRONTEND_APIS = [
  (id) => `https://api.piped.private.coffee/streams/${id}`,
  (id) => `https://pipedapi.nosebs.ru/streams/${id}`,
  (id) => `https://pipedapi.reallyaweso.me/streams/${id}`,
  (id) => `https://pipedapi.adminforge.de/streams/${id}`,
  (id) => `https://pipedapi.syncpundit.io/streams/${id}`,
  (id) => `https://invidious.nerdvpn.de/api/v1/videos/${id}`,
  (id) => `https://yewtu.be/api/v1/videos/${id}`,
];

const RECOVERABLE_ERRORS = [
  /HTTP (?:Error )?(?:403|408|429|5\d\d)\b|timed? out|timeout|connection (?:reset|refused)|temporary failure/i,
  /not a bot|confirm your age|age.restricted|LOGIN_REQUIRED|page needs to be reloaded/i,
  /unable to download|requested format is not available|no video formats|(?:signature|challenge) solving failed/i,
  /(?:failed|unable) to extract|player responses are invalid|no devolvió metadatos|duración verificable/i,
  /no produjo un archivo|no contiene una pista|no se pudo leer la duración/i,
];

/**
 * Source rendition by delivery budget (yt-dlp `res` = short side of the frame).
 * The compressor keeps the source geometry, so the rendition decides the encode
 * cost: 4K/AV1 cannot be re-encoded in time on the server and looks worse than
 * 360p at ~350 kbps. Tiers keep x264 near 0.04 bits/pixel at 30 fps.
 * [minimum total kbps the budget allows, short side]
 */
const ATTACHMENT_RES_TIERS = [[2600, 1080], [1200, 720], [560, 480], [300, 360], [160, 240]];
// R2: keep YouTube's own H.264 under the remux cap so hosting skips the re-encode.
const HOSTED_RES_TIERS = [[4500, 1080], [2500, 720]];

function sourceResolutionCap({ durationSeconds, targetBytes, hostedDelivery } = {}) {
  const seconds = Number(durationSeconds);
  if (!(seconds > 0) || !(targetBytes > 0)) return hostedDelivery ? 1080 : 720;
  const budgetKbps = (targetBytes * 8) / seconds / 1000;
  const tiers = hostedDelivery ? HOSTED_RES_TIERS : ATTACHMENT_RES_TIERS;
  return tiers.find(([minKbps]) => budgetKbps >= minKbps)?.[1] ?? (hostedDelivery ? 480 : 144);
}

function extractVideoId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be' || host === 'www.youtu.be') {
      return (u.pathname.split('/').filter(Boolean)[0] || '').slice(0, 20);
    }
    const v = u.searchParams.get('v');
    if (v) return v.slice(0, 20);
    const parts = u.pathname.split('/').filter(Boolean);
    const markers = new Set(['shorts', 'embed', 'live', 'v']);
    for (let i = 0; i < parts.length; i += 1) {
      if (markers.has(parts[i]) && parts[i + 1]) return parts[i + 1].slice(0, 20);
    }
  } catch {
    // fall through
  }
  return null;
}

/** maxShortSide: prefer the largest stream within it, else the smallest above it. */
function pickFallbackStreams(formats, maxShortSide = Infinity) {
  const available = formats.filter((format) => /^https?:\/\//i.test(format?.url));
  const mime = (format) => format.mimeType || format.type || '';
  const codecs = (format) => `${mime(format)} ${format.codec || ''}`;
  const isAvc = (format) => /\b(?:avc[13]|h264)\b/i.test(codecs(format));
  const isAac = (format) => /\b(?:mp4a|aac)\b/i.test(codecs(format));
  const labelled = (format) => parseInt(format.qualityLabel || format.quality, 10) || 0;
  const height = (format) => {
    const width = Number(format.width) || 0;
    const tall = Number(format.height) || 0;
    return width && tall ? Math.min(width, tall) : tall || labelled(format);
  };
  const fits = (format) => height(format) <= maxShortSide;
  const isMuxed = (format) => Boolean(format.muxed || /\b(?:mp4a|aac|opus|vorbis)\b/i.test(codecs(format)));

  const audio = available
    .filter((format) => /^audio\//i.test(mime(format)))
    .sort((a, b) =>
      Number(Boolean(b.audioTrack?.audioIsDefault)) - Number(Boolean(a.audioTrack?.audioIsDefault)) ||
      Number(isAac(b)) - Number(isAac(a)) ||
      (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0)
    )[0];
  const best = available
    .filter((format) => /^video\//i.test(mime(format)) && (audio || isMuxed(format)))
    .sort((a, b) => Number(fits(b)) - Number(fits(a)) ||
      (fits(a) ? height(b) - height(a) : height(a) - height(b)) ||
      Number(isMuxed(b)) - Number(isMuxed(a)) || Number(isAvc(b)) - Number(isAvc(a)))[0];
  if (!best) return null;
  return isMuxed(best) ? { directUrl: best.url } : { directUrl: best.url, audioUrl: audio.url };
}

function pickFromPipedOrInvidious(payload, maxShortSide) {
  if (!payload || typeof payload !== 'object') return null;

  if (Array.isArray(payload.videoStreams) || Array.isArray(payload.audioStreams)) {
    const streams = pickFallbackStreams([
      ...(payload.videoStreams || []).map((s) => ({ ...s, muxed: s.videoOnly === false })),
      ...(payload.audioStreams || []),
    ], maxShortSide);
    if (streams) {
      return {
        ...streams,
        title: payload.title || 'youtube',
        durationSeconds: Number.isFinite(Number(payload.duration)) ? Number(payload.duration) : null,
      };
    }
  }

  const streams = pickFallbackStreams([
    ...(payload.formatStreams || []).map((s) => ({ ...s, muxed: true })),
    ...(payload.adaptiveFormats || []),
  ], maxShortSide);
  if (!streams) return null;
  return {
    ...streams,
    title: payload.title || 'youtube',
    durationSeconds: Number.isFinite(Number(payload.lengthSeconds))
      ? Number(payload.lengthSeconds)
      : null,
  };
}

async function innertubePlayer(videoId, client, signal) {
  const body = {
    context: {
      client: {
        clientName: client.name,
        clientVersion: client.version,
        hl: 'en',
        gl: 'US',
      },
    },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
  };
  if (client.clientScreen) body.context.client.clientScreen = client.clientScreen;
  if (client.androidSdkVersion) body.context.client.androidSdkVersion = client.androidSdkVersion;
  if (client.deviceModel) body.context.client.deviceModel = client.deviceModel;
  if (client.userAgent) body.context.client.userAgent = client.userAgent;
  if (client.thirdParty) {
    body.context.thirdParty = { embedUrl: 'https://www.youtube.com/' };
  }

  const res = await fetch(
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': UA,
        'X-YouTube-Client-Name': '1',
        'X-YouTube-Client-Version': client.version,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    }
  );
  if (!res.ok) return null;
  return res.json();
}

async function tryInnertube(videoId, skip, attempted, signal, maxShortSide) {
  for (const client of INNERTUBE_CLIENTS) {
    if (signal.aborted) return null;
    if (attempted.has(client.name)) continue;
    attempted.add(client.name);
    try {
      const j = await innertubePlayer(videoId, client, signal);
      if (!j) continue;
      const status = j.playabilityStatus && j.playabilityStatus.status;
      const streams = pickFallbackStreams([
        ...(j.streamingData?.formats || []).map((format) => ({ ...format, muxed: true })),
        ...(j.streamingData?.adaptiveFormats || []),
      ], maxShortSide);
      if (streams && !skip.has(streams.directUrl) && status === 'OK' && j.videoDetails?.isLive !== true) {
        const title =
          j.videoDetails?.title ||
          j.microformat?.playerMicroformatRenderer?.title?.simpleText ||
          'youtube';
        const duration = Number(j.videoDetails?.lengthSeconds);
        return {
          ...streams,
          title,
          id: videoId,
          durationSeconds: Number.isFinite(duration) ? duration : null,
          requestHeaders: {
            Referer: 'https://www.youtube.com/',
            'User-Agent': UA,
          },
        };
      }
    } catch {
      // try next client
    }
  }
  return null;
}

async function tryFrontends(videoId, skip, attempted, signal, maxShortSide) {
  for (const build of FRONTEND_APIS) {
    if (signal.aborted) return null;
    const url = build(videoId);
    if (attempted.has(url)) continue;
    attempted.add(url);
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': UA },
        signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
      });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text || text[0] !== '{') continue;
      const payload = JSON.parse(text);
      if (payload.error || payload.livestream === true || payload.liveNow === true ||
          (payload.videoId && payload.videoId !== videoId)) continue;
      const picked = pickFromPipedOrInvidious(payload, maxShortSide);
      if (picked && !skip.has(picked.directUrl)) {
        return {
          ...picked,
          id: videoId,
          requestHeaders: {
            Referer: 'https://www.youtube.com/',
            'User-Agent': UA,
          },
        };
      }
    } catch {
      // next
    }
  }
  return null;
}

const provider = {
  id: 'youtube',
  label: 'YouTube',
  hosts: [
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'music.youtube.com',
    'youtu.be',
    'www.youtu.be',
    'youtube-nocookie.com',
    'www.youtube-nocookie.com',
  ],
  matches(host) {
    return (
      host === 'youtu.be' ||
      host === 'www.youtu.be' ||
      host.endsWith('youtube.com') ||
      host.endsWith('youtube-nocookie.com')
    );
  },
  formatSelector() {
    return BEST_VIDEO_WITH_AUDIO;
  },
  /** yt-dlp -S for the delivery budget; attachments also prefer ≤30 fps. */
  formatSort(budget = {}) {
    const cap = sourceResolutionCap(budget);
    return budget.hostedDelivery
      ? `res:${cap},vcodec:avc,acodec:m4a`
      : `res:${cap},fps:30,vcodec:avc,acodec:m4a`;
  },
  /**
   * Normalize watch / shorts / youtu.be / share URLs to a clean watch URL.
   */
  normalizeUrl(rawUrl) {
    let u;
    try {
      u = new URL(rawUrl);
    } catch {
      return rawUrl;
    }

    const host = u.hostname.toLowerCase();
    let id = null;

    if (host === 'youtu.be' || host === 'www.youtu.be') {
      id = u.pathname.split('/').filter(Boolean)[0] || null;
    } else {
      id = u.searchParams.get('v');
      if (!id) {
        const parts = u.pathname.split('/').filter(Boolean);
        const markers = new Set(['shorts', 'embed', 'live', 'v', 'watch']);
        for (let i = 0; i < parts.length; i += 1) {
          if (markers.has(parts[i]) && parts[i + 1] && parts[i] !== 'watch') {
            id = parts[i + 1];
            break;
          }
        }
      }
    }

    if (!id) return rawUrl;
    id = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20);
    if (!id) return rawUrl;
    return `https://www.youtube.com/watch?v=${id}`;
  },
  extraArgs() {
    // Let yt-dlp maintain the default clients and use its EJS challenge solver.
    return [
      '-4',
      '-N', '1',
      '--js-runtimes',
      `node:${process.execPath}`,
      '--remote-components',
      'ejs:github',
      '--socket-timeout', '8',
      '--retries', '1',
      '--extractor-retries', '1',
      '--fragment-retries', '1',
      '--retry-sleep', 'http:1',
      '--retry-sleep', 'fragment:1',
      '--abort-on-unavailable-fragments',
    ];
  },
  ytdlpRecovery: {
    requireDuration: true,
    requireAudio: true,
    metadataTimeoutMs: 30000,
    fallbackAttempts: 3,
    fallbackLookupMs: 25000,
    profiles: [
      { name: 'default' },
      {
        name: 'checked-formats',
        downloadArgs: ['--check-formats'],
      },
      {
        name: 'alternate-clients',
        args: ['--extractor-args', 'youtube:player_client=web_embedded,android_vr,web_safari'],
        downloadArgs: ['--check-formats'],
      },
    ],
    shouldRetry(error) {
      return RECOVERABLE_ERRORS.some((pattern) => pattern.test(error.message));
    },
    exhaustedError(cause) {
      return new Error('YouTube no ofreció una descarga utilizable desde el servidor tras probar varias rutas.', { cause });
    },
  },
  /** Public sources after yt-dlp recovery. Keep discovery state per job. */
  async fetchFallbackMedia(pageUrl, ctx = {}) {
    const videoId = extractVideoId(pageUrl);
    if (!videoId) {
      throw new Error('No se pudo extraer el ID del vídeo de YouTube.');
    }
    const skip = ctx.skipUrls instanceof Set ? ctx.skipUrls : new Set(ctx.skipUrls || []);
    const attempted = ctx.attemptedSources || new Set();
    const signal = ctx.signal || AbortSignal.timeout(25000);
    const maxShortSide = ctx.sourceBudget ? sourceResolutionCap(ctx.sourceBudget) : Infinity;

    const take = (candidate) => {
      if (!candidate || !candidate.directUrl) return null;
      if (skip.has(candidate.directUrl)) return null;
      return { ...candidate, id: videoId };
    };

    const official = OFFICIAL_CDN_BY_ID[videoId];
    if (official) {
      const hit = take({ ...official, id: videoId });
      if (hit) return hit;
    }

    const innertubeSignal = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
    const fromInnertube = await tryInnertube(videoId, skip, attempted, innertubeSignal, maxShortSide);
    if (fromInnertube) return fromInnertube;
    const fromFrontend = await tryFrontends(videoId, skip, attempted, signal, maxShortSide);
    if (fromFrontend) return fromFrontend;

    throw new Error(
      'No se encontró una fuente alternativa de YouTube con vídeo y audio.'
    );
  },
};

module.exports = provider;
module.exports.matchesHost = (host) => matchesHost(provider, host);
module.exports._test = {
  extractVideoId,
  pickFallbackStreams,
  sourceResolutionCap,
  OFFICIAL_CDN_BY_ID,
};
