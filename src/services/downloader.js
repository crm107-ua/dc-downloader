const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { execFileSync } = require('child_process');
const { getConfig } = require('../config');
const { resolveProviderByUrl, resolveProviderById } = require('../providers');
const { BEST_VIDEO_WITH_AUDIO } = require('../providers/formats');
const {
  run,
  compressToLimit,
  prepareForHostedDelivery,
  probeDuration,
  normalizeQualityMode,
  renderSlideshow,
  HOSTED_PLAYABLE_BYTES,
} = require('./compressor');
const { scheduleTempCleanup } = require('./tempCleanup');
const {
  isR2Configured,
  uploadFile,
  buildObjectKey,
  enforceStorageBudget,
} = require('./r2Storage');
const { mapRange } = require('../utils/progress');

let aria2cAvailable = null;
function hasAria2c() {
  if (aria2cAvailable != null) return aria2cAvailable;
  try {
    execFileSync('aria2c', ['-v'], { stdio: 'ignore', windowsHide: true });
    aria2cAvailable = true;
  } catch {
    aria2cAvailable = false;
  }
  return aria2cAvailable;
}

/** DASH/HLS manifests are not media files; aria2c would save the playlist as the output. */
function isAdaptivePlaylistUrl(url) {
  return /\.(?:mpd|m3u8)(?:[?#]|$)/i.test(String(url || ''));
}

/** YouTube/googlevideo often returns HTTP 403 to aria2c multi-connection downloads. */
function canUseAria2cForUrl(url, providerId = '') {
  if (!hasAria2c()) return false;
  if (providerId === 'youtube') return false;
  const u = String(url || '').toLowerCase();
  if (
    u.includes('googlevideo.com') ||
    u.includes('youtube.com') ||
    u.includes('youtu.be') ||
    u.includes('youtube-nocookie.com')
  ) {
    return false;
  }
  return true;
}

function ensureTempDir(tempDir) {
  const absolute = path.resolve(tempDir);
  fs.mkdirSync(absolute, { recursive: true });
  return absolute;
}

function cookiesArgs(config) {
  const args = [];
  if (config.cookiesFile) {
    const resolved = path.resolve(config.cookiesFile);
    if (!fs.existsSync(resolved)) {
      throw new Error(`COOKIES_FILE no existe: ${resolved}`);
    }
    args.push('--cookies', resolved);
  }
  if (config.cookiesFromBrowser) {
    args.push('--cookies-from-browser', config.cookiesFromBrowser);
  }
  return args;
}

function providerExtraArgs(provider, options = {}) {
  if (!provider || typeof provider.extraArgs !== 'function') return [];
  const args = provider.extraArgs(options);
  return Array.isArray(args) ? args : [];
}

function providerFormatSelector(provider) {
  if (provider && typeof provider.formatSelector === 'function') {
    return provider.formatSelector();
  }
  return BEST_VIDEO_WITH_AUDIO;
}

const DEFAULT_FORMAT_SORT = 'res,vcodec:avc,acodec:m4a';

function providerFormatSort(provider, sourceBudget) {
  if (provider && typeof provider.formatSort === 'function') {
    return provider.formatSort(sourceBudget || {}) || DEFAULT_FORMAT_SORT;
  }
  return DEFAULT_FORMAT_SORT;
}

/** What the delivery can carry; providers use it to pick a source rendition. */
function sourceBudgetFor(config, r2Ready, durationSeconds) {
  const hostedDelivery = Boolean(r2Ready && durationSeconds > config.r2LongVideoSeconds);
  return {
    durationSeconds: Number(durationSeconds) > 0 ? Number(durationSeconds) : null,
    targetBytes: hostedDelivery ? HOSTED_PLAYABLE_BYTES : config.maxFileSizeBytes,
    hostedDelivery,
  };
}

function normalizeUrl(url, provider) {
  if (provider && typeof provider.normalizeUrl === 'function') {
    return provider.normalizeUrl(url);
  }
  return url;
}

function parseYtDlpPercent(text) {
  const match = /\[download\]\s+(\d{1,3}(?:\.\d+)?)%/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? Math.min(100, value) : null;
}

function parseDumpJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) throw new Error('yt-dlp no devolvió metadatos.');

  // Prefer a full JSON object even if warnings polluted stdout
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = text.slice(start, end + 1);
    try {
      return JSON.parse(candidate);
    } catch {
      // fall through to line-based parse
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') && l.endsWith('}'));
  if (!lines.length) {
    throw new Error('No se pudo parsear metadatos de yt-dlp (JSON inválido).');
  }
  return JSON.parse(lines[lines.length - 1]);
}

/**
 * Ask the provider (if it supports it) whether this URL is a multi-item carousel.
 */
async function listMediaChoices(url) {
  const config = getConfig();
  const provider = resolveProviderByUrl(url);
  if (!provider || typeof provider.listMediaChoices !== 'function') {
    return null;
  }
  const resolvedUrl = normalizeUrl(url, provider);
  return provider.listMediaChoices(resolvedUrl, {
    run,
    cookiesArgs: cookiesArgs(config),
  });
}

async function fetchMetadata(url, config, provider, downloadOptions = {}) {
  // Light metadata first — avoids multi‑MB dump-json parse issues on YouTube
  const printArgs = [
    '--no-playlist',
    '--no-warnings',
    '--skip-download',
    '--print',
    '%(.{id,title,duration,webpage_url,live_status})j',
    // Full info dict for `--load-info-json`, so the download skips a second extraction.
    ...(downloadOptions.infoJsonPath ? ['--print-to-file', '%()j', downloadOptions.infoJsonPath] : []),
    ...(downloadOptions.profile?.args || []),
    ...providerExtraArgs(provider, downloadOptions),
    ...cookiesArgs(config),
    url,
  ];

  try {
    const { stdout } = await run('yt-dlp', printArgs, {
      timeoutMs: provider?.ytdlpRecovery?.metadataTimeoutMs || 90000,
    });
    const meta = parseDumpJson(stdout);
    if (meta && (meta.id || meta.title || meta.duration != null)) {
      return meta;
    }
  } catch (err) {
    if (provider?.ytdlpRecovery) throw err;
  }
  if (provider?.ytdlpRecovery) throw new Error('yt-dlp no devolvió metadatos.');

  const args = [
    '--dump-json',
    '--no-playlist',
    '--no-warnings',
    ...providerExtraArgs(provider, downloadOptions),
    ...cookiesArgs(config),
    url,
  ];
  const { stdout } = await run('yt-dlp', args, { timeoutMs: 120000 });
  return parseDumpJson(stdout);
}

function assertDuration(meta, maxDurationSeconds, requireDuration = false) {
  const duration = Number(meta.duration ?? NaN);
  if (!Number.isFinite(duration) || (requireDuration && duration <= 0)) {
    if (requireDuration) throw new Error('El vídeo no tiene una duración verificable antes de descargar.');
    return null;
  }
  if (duration > maxDurationSeconds) {
    const mins = Math.floor(maxDurationSeconds / 60);
    const error = new Error(
      `El video dura ${Math.round(duration)}s y el máximo permitido es ${maxDurationSeconds}s (~${mins} min).`
    );
    error.code = 'MAX_DURATION';
    throw error;
  }
  return duration;
}

async function downloadRaw(
  url,
  provider,
  outTemplate,
  config,
  onDownloadPercent,
  durationSeconds = null,
  downloadOptions = {}
) {
  const isPhoto = downloadOptions.mediaKind === 'photo';
  const hostedDelivery = Boolean(downloadOptions.hostedDelivery);
  const providerId = provider && provider.id ? provider.id : '';
  // YouTube googlevideo often 403s with multi-connection / aria2c — keep serial
  // even when the logical provider is Spotify (MV resolved to a YouTube URL).
  const serialDownload = providerId === 'youtube' || isYoutubeUrl(url);
  const profile = downloadOptions.profile;
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--newline',
    '--progress',
    '--no-write-subs',
    '--no-write-auto-subs',
    '-N',
    serialDownload
      ? '1'
      : hostedDelivery || (Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 300)
        ? '16'
        : '8',
    ...providerExtraArgs(provider, downloadOptions),
    ...(profile?.args || []),
    ...(profile?.downloadArgs || []),
  ];
  if (canUseAria2cForUrl(url, providerId)) {
    args.push('--downloader', 'aria2c', '--downloader-args', 'aria2c:-x16 -s16 -k1M');
  }
  if (!isPhoto) {
    args.push(
      '-f',
      profile?.format || providerFormatSelector(provider),
      '-S',
      downloadOptions.formatSort || DEFAULT_FORMAT_SORT,
      '--merge-output-format',
      'mp4/mkv'
    );
  }

  // A saved extraction skips the site's player requests; the URL path extracts again.
  const source = downloadOptions.infoJsonPath ? ['--load-info-json', downloadOptions.infoJsonPath] : [url];
  args.push('-o', outTemplate, ...cookiesArgs(config), ...source);

  const timeoutMs = hostedDelivery
    ? Math.min(60 * 60 * 1000, Math.max(15 * 60 * 1000, Math.ceil(Number(durationSeconds || 600) * 8000)))
    : 300000;

  let buffer = '';
  await run('yt-dlp', args, {
    timeoutMs: Math.min(timeoutMs, downloadOptions.timeoutMs ?? Infinity),
    rollingBuffer: true,
    onStderr: (text) => {
      buffer += text;
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() || '';
      for (const line of parts) {
        const pct = parseYtDlpPercent(line);
        if (pct != null && typeof onDownloadPercent === 'function') {
          onDownloadPercent(pct);
        }
      }
    },
  });

  if (typeof onDownloadPercent === 'function') onDownloadPercent(100);
}

/** True when yt-dlp wrote a non-empty info JSON (`--print-to-file %()j`). */
function savedInfoJson(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(1);
      return fs.readSync(fd, head, 0, 1, 0) === 1 && head.toString() === '{';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function findDownloadedFile(jobDir, jobId) {
  const entries = fs.readdirSync(jobDir);
  const match = entries.find((name) => name.startsWith(`${jobId}.`) &&
    !/\.(?:json|part(?:-Frag\d+)?|ytdl)$|\.f\d+\.[^.]+$/i.test(name));
  if (!match) {
    throw new Error('yt-dlp no produjo un archivo descargable.');
  }
  return path.join(jobDir, match);
}

function isImagePath(filePath) {
  return /\.(jpe?g|png|webp|gif)$/i.test(filePath);
}

async function downloadDirectUrl(directUrl, destPath, onDownloadPercent, requestHeaders = null, deadline = null) {
  const remaining = () => {
    if (deadline == null) return 45 * 60 * 1000;
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error('La descarga directa agotó el tiempo disponible.');
    return ms;
  };
  const headers =
    requestHeaders && typeof requestHeaders === 'object' ? { ...requestHeaders } : null;
  const playlist = isAdaptivePlaylistUrl(directUrl);
  const googleVideo = isYoutubeUrl(directUrl);

  // googlevideo: Node fetch often 403s; yt-dlp serial (-N 1) works when the URL is valid.
  if (!playlist && googleVideo) {
    const gvArgs = [
      '--no-warnings',
      '--newline',
      '--no-playlist',
      '--progress',
      '-N',
      '1',
      '-4',
      '-o',
      destPath,
      '--no-part',
      ...(deadline == null ? [] : ['--socket-timeout', '8', '--retries', '1', '--force-overwrites']),
    ];
    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        if (key && value != null) gvArgs.push('--add-header', `${key}:${value}`);
      }
    }
    gvArgs.push(directUrl);
    try {
      const onChunk = (text) => {
        const pct = parseYtDlpPercent(text);
        if (pct != null && typeof onDownloadPercent === 'function') onDownloadPercent(pct);
      };
      await run('yt-dlp', gvArgs, {
        timeoutMs: remaining(),
        onStdout: onChunk,
        onStderr: onChunk,
      });
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        if (typeof onDownloadPercent === 'function') onDownloadPercent(100);
        return;
      }
    } catch (gvErr) {
      console.warn(`[direct] googlevideo yt-dlp falló: ${errorDetail(gvErr)}`);
    }
    // Last resort: plain fetch
    const res = await fetch(directUrl, {
      redirect: 'follow',
      signal: deadline == null ? undefined : AbortSignal.timeout(remaining()),
      headers: {
        'User-Agent':
          headers?.['User-Agent'] ||
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Referer: headers?.Referer || 'https://www.youtube.com/',
        ...(headers || {}),
      },
    });
    if (!res.ok) {
      throw new Error(`Descarga directa falló (HTTP ${res.status}).`);
    }
    if (!res.body) {
      throw new Error('La descarga directa no devolvió cuerpo.');
    }
    const { Readable } = require('stream');
    const { pipeline } = require('stream/promises');
    const total = Number(res.headers.get('content-length') || 0);
    let received = 0;
    let lastPct = -1;
    const nodeIn = Readable.fromWeb(res.body);
    nodeIn.on('data', (chunk) => {
      received += chunk.length;
      if (!total || typeof onDownloadPercent !== 'function') return;
      const pct = Math.min(99, Math.floor((received / total) * 100));
      if (pct !== lastPct) {
        lastPct = pct;
        onDownloadPercent(pct);
      }
    });
    await pipeline(nodeIn, fs.createWriteStream(destPath));
    if (!fs.existsSync(destPath) || fs.statSync(destPath).size <= 0) {
      throw new Error('La descarga directa no devolvió datos.');
    }
    if (typeof onDownloadPercent === 'function') onDownloadPercent(100);
    return;
  }

  // 1) aria2c multi-connection — fast on publisher CDNs (not YouTube/googlevideo).
  if (!playlist && canUseAria2cForUrl(directUrl)) {
    try {
      const dir = path.dirname(destPath);
      const name = path.basename(destPath);
      const args = [
        '-x',
        '16',
        '-s',
        '16',
        '-k',
        '1M',
        '-j',
        '16',
        '--file-allocation=none',
        '--allow-overwrite=true',
        '--auto-file-renaming=false',
        '--console-log-level=warn',
        '--summary-interval=1',
        '-d',
        dir,
        '-o',
        name,
      ];
      if (headers) {
        for (const [key, value] of Object.entries(headers)) {
          if (key && value != null) args.push('--header', `${key}: ${value}`);
        }
      }
      args.push(directUrl);
      if (typeof onDownloadPercent === 'function') onDownloadPercent(5);
      await run('aria2c', args, { timeoutMs: remaining() });
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        if (typeof onDownloadPercent === 'function') onDownloadPercent(100);
        return;
      }
    } catch (ariaErr) {
      console.warn(`[direct] aria2c falló: ${errorDetail(ariaErr)}`);
    }
  }

  // 2) yt-dlp native (aria2c only for non-YouTube URLs; serial for googlevideo)
  const args = [
    '--no-warnings',
    '--newline',
    '--no-playlist',
    '--progress',
    '-N',
    googleVideo ? '1' : '16',
    '-o',
    destPath,
    '--no-part',
    ...(deadline == null ? [] : ['--socket-timeout', '8', '--retries', '1', '--force-overwrites']),
  ];
  if (playlist) {
    // Separate video/audio representations (v.redd.it DASH). Merge to one MP4.
    args.push('-f', 'bv*+ba/b', '--merge-output-format', 'mp4');
  } else if (canUseAria2cForUrl(directUrl)) {
    args.push('--downloader', 'aria2c', '--downloader-args', 'aria2c:-x16 -s16 -k1M');
  }
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key && value != null) args.push('--add-header', `${key}:${value}`);
    }
  }
  args.push(directUrl);

  try {
    const onChunk = (text) => {
      const pct = parseYtDlpPercent(text);
      if (pct != null && typeof onDownloadPercent === 'function') onDownloadPercent(pct);
    };
    await run('yt-dlp', args, {
      timeoutMs: remaining(),
      onStdout: onChunk,
      onStderr: onChunk,
    });
    if (!fs.existsSync(destPath) || fs.statSync(destPath).size <= 0) {
      throw new Error('yt-dlp no escribió el archivo directo.');
    }
    if (typeof onDownloadPercent === 'function') onDownloadPercent(100);
    return;
  } catch (ytErr) {
    if (playlist) throw ytErr;
    console.warn(`[direct] yt-dlp falló, usando fetch: ${errorDetail(ytErr)}`);
  }

  const res = await fetch(directUrl, {
    redirect: 'follow',
    signal: deadline == null ? undefined : AbortSignal.timeout(remaining()),
    headers: headers || undefined,
  });
  if (!res.ok) {
    throw new Error(`Descarga directa falló (HTTP ${res.status}).`);
  }
  if (!res.body) {
    throw new Error('La descarga directa no devolvió cuerpo.');
  }

  const { Readable } = require('stream');
  const { pipeline } = require('stream/promises');
  const total = Number(res.headers.get('content-length') || 0);
  let received = 0;
  let lastPct = -1;
  const nodeIn = Readable.fromWeb(res.body);
  nodeIn.on('data', (chunk) => {
    received += chunk.length;
    if (!total || typeof onDownloadPercent !== 'function') return;
    const pct = Math.min(99, Math.floor((received / total) * 100));
    if (pct !== lastPct) {
      lastPct = pct;
      onDownloadPercent(pct);
    }
  });
  await pipeline(nodeIn, fs.createWriteStream(destPath));
  if (!fs.existsSync(destPath) || fs.statSync(destPath).size <= 0) {
    throw new Error('La descarga directa no devolvió datos.');
  }
  if (typeof onDownloadPercent === 'function') onDownloadPercent(100);
}

function fallbackDestPath(jobDir, jobId, fb) {
  const kind = fb.mediaKind === 'image' || fb.mediaKind === 'photo' ? 'image' : 'video';
  let ext = typeof fb.fileExt === 'string' ? fb.fileExt : '';
  if (!ext) {
    const fromUrl = /\.([a-z0-9]+)(?:\?|$)/i.exec(fb.directUrl || '');
    ext = fromUrl ? `.${fromUrl[1].toLowerCase()}` : kind === 'image' ? '.jpg' : '.mp4';
  }
  if (!ext.startsWith('.')) ext = `.${ext}`;
  return path.join(jobDir, `${jobId}${ext}`);
}

function isYoutubeUrl(url) {
  const u = String(url || '').toLowerCase();
  return (
    u.includes('youtube.com') ||
    u.includes('youtu.be') ||
    u.includes('youtube-nocookie.com') ||
    u.includes('googlevideo.com')
  );
}

function errorDetail(err) {
  return String(err.message || err).replace(/https?:\/\/[^\s'"]+/g, '[URL]').slice(-1200);
}

async function resolveFallbackMedia(provider, resolvedUrl, extra = {}) {
  if (typeof provider.fetchFallbackMedia !== 'function') {
    throw new Error('Provider sin fallback.');
  }
  return provider.fetchFallbackMedia(resolvedUrl, { run, ...extra });
}

const SLIDESHOW_SECONDS_PER_IMAGE = 3;

/**
 * Photo post with several images (fb.images, optional fb.audioUrl) → MP4 at rawPath.
 * The audio is optional: without it the slideshow is still the post's content.
 */
async function downloadSlideshow(fb, jobDir, jobId, rawPath, onProgress, deadline, platform) {
  const imagePaths = [];
  try {
    for (const [index, imageUrl] of fb.images.entries()) {
      const imagePath = path.join(jobDir, `${jobId}-img-${index}`);
      await downloadDirectUrl(imageUrl, imagePath, null, fb.requestHeaders || null, deadline);
      imagePaths.push(imagePath);
      onProgress(mapRange(((index + 1) / fb.images.length) * 100, 8, 55), 'download');
    }
    let audioPath = null;
    if (fb.audioUrl) {
      audioPath = path.join(jobDir, `${jobId}-audio`);
      try {
        await downloadDirectUrl(fb.audioUrl, audioPath, null, fb.requestHeaders || null, deadline);
      } catch (err) {
        console.warn(`[${platform}] slideshow audio unavailable: ${errorDetail(err)}`);
        audioPath = null;
      }
    }
    const rendered = await renderSlideshow(imagePaths, audioPath, rawPath, {
      secondsPerImage: SLIDESHOW_SECONDS_PER_IMAGE,
    });
    console.log(
      `[${platform}] slideshow images=${imagePaths.length} ${rendered.width}x${rendered.height} ` +
      `audio=${audioPath ? 'yes' : 'no'} duration=${rendered.durationSeconds}s`
    );
  } finally {
    for (const file of [...imagePaths, path.join(jobDir, `${jobId}-audio`)]) {
      await fs.promises.rm(file, { force: true }).catch(() => {});
    }
  }
}

async function downloadViaFallbackCandidates({
  provider,
  resolvedUrl,
  jobDir,
  jobId,
  onProgress,
  durationCap,
  knownDuration,
  platform,
  sourceBudget,
}) {
  const recovery = provider.ytdlpRecovery;
  const attemptedSources = new Set();
  const tried = new Set();
  let lastErr = null;
  for (let attempt = 0; attempt < (recovery?.fallbackAttempts || 8); attempt += 1) {
    let fb;
    try {
      const signal = recovery && AbortSignal.timeout(recovery.fallbackLookupMs);
      fb = await resolveFallbackMedia(provider, resolvedUrl, {
        skipUrls: tried, attemptedSources, signal, sourceBudget,
      });
    } catch (err) {
      lastErr = err;
      break;
    }
    const slideshow = Array.isArray(fb?.images) && fb.images.length > 1;
    const candidateKey = slideshow ? fb.images[0] : fb?.directUrl;
    if (!candidateKey) {
      lastErr = new Error('Fallback sin URL directa.');
      break;
    }
    if (tried.has(candidateKey)) {
      lastErr = new Error('Fallback repitió la misma URL.');
      break;
    }
    tried.add(candidateKey);
    const duration = slideshow
      ? fb.images.length * SLIDESHOW_SECONDS_PER_IMAGE
      : Number(fb.durationSeconds) > 0 ? fb.durationSeconds : knownDuration;
    if (recovery?.requireDuration && !(Number(duration) > 0)) {
      lastErr = new Error('La fuente alternativa no tiene una duración verificable antes de descargar.');
      continue;
    }
    if (duration != null) assertDuration({ duration }, durationCap);
    const deadline = recovery ? Date.now() + (duration > 300 ? 180000 : 45000) : null;
    const rawPath = slideshow
      ? path.join(jobDir, `${jobId}.mp4`)
      : fb.audioUrl ? path.join(jobDir, `${jobId}.mkv`) : fallbackDestPath(jobDir, jobId, fb);
    const videoPath = fb.audioUrl && !slideshow ? path.join(jobDir, `${jobId}-video`) : rawPath;
    const audioPath = path.join(jobDir, `${jobId}-audio`);
    try {
      console.log(
        `[${platform}] fallback candidate ${attempt + 1}: ${new URL(candidateKey).hostname}` +
        `${slideshow ? ` (${fb.images.length} fotos)` : fb.mediaKind === 'image' ? ' (foto)' : ''}`
      );
      if (slideshow) {
        await downloadSlideshow(fb, jobDir, jobId, rawPath, onProgress, deadline, platform);
        await probeDuration(rawPath, { requireAudio: false });
        return { fb, rawPath };
      }
      await downloadDirectUrl(
        fb.directUrl,
        videoPath,
        (dlPct) => {
          onProgress(mapRange(dlPct, 8, fb.audioUrl ? 60 : 72), 'download');
        },
        fb.requestHeaders || null,
        deadline
      );
      if (fb.audioUrl) {
        await downloadDirectUrl(
          fb.audioUrl,
          audioPath,
          (dlPct) => onProgress(mapRange(dlPct, 60, 71), 'download'),
          fb.requestHeaders || null,
          deadline
        );
        await run(
          'ffmpeg',
          [
            '-y', '-i', videoPath, '-i', audioPath,
            '-map', '0:V:0', '-map', '1:a:0', '-c', 'copy', rawPath,
          ],
          { timeoutMs: 60000, rollingBuffer: true }
        );
      }
      if (!isImagePath(rawPath) && fb.mediaKind !== 'image' && fb.mediaKind !== 'photo') {
        await probeDuration(rawPath, { requireAudio: recovery?.requireAudio });
      }
      return { fb, rawPath };
    } catch (err) {
      lastErr = err;
      console.warn(`[${platform}] fallback candidate failed: ${errorDetail(err)}`);
      try {
        fs.rmSync(rawPath, { force: true });
      } catch {
        // ignore
      }
    } finally {
      if (fb.audioUrl && !slideshow) {
        await fs.promises.rm(videoPath, { force: true }).catch(() => {});
        await fs.promises.rm(audioPath, { force: true }).catch(() => {});
      }
    }
  }
  throw lastErr || new Error('No hay fuente alternativa pública para este vídeo.');
}

async function runYtdlpVideoPipeline({
  resolvedUrl,
  provider,
  config,
  downloadOptions,
  r2Ready,
  platform,
  jobDir,
  jobId,
  onProgress,
  report = {},
}) {
  const recovery = provider.ytdlpRecovery;
  const durationCap = config.maxDurationSeconds;
  const isPhoto = downloadOptions.mediaKind === 'photo';
  const profiles = (typeof recovery?.profiles === 'function' ? recovery.profiles(config) : recovery?.profiles) ||
    [{ name: 'default' }];
  let meta;
  let preDuration;
  let downloadDeadline;
  let startedDownload = false;

  const startDownload = async () => {
    if (startedDownload) return;
    startedDownload = true;
    await onProgress(8, 'metadata');
    await onProgress(8, 'download');
  };

  for (const [index, profile] of profiles.entries()) {
    const attemptOptions = { ...downloadOptions, profile };
    const prefix = `${jobId}-${index}`;
    // Not `${prefix}.…`: findDownloadedFile matches that prefix.
    const infoJsonPath = recovery?.reuseMetadata && !isPhoto ? path.join(jobDir, `${prefix}-meta.json`) : null;
    let reuseInfo = false;
    let stage = 'metadata';
    try {
      if (!isPhoto && !meta) {
        const candidate = await fetchMetadata(resolvedUrl, config, provider, { ...attemptOptions, infoJsonPath });
        reuseInfo = Boolean(infoJsonPath) && savedInfoJson(infoJsonPath);
        if (recovery?.requireDuration && ['is_live', 'is_upcoming', 'post_live'].includes(candidate.live_status)) {
          throw new Error('El directo sigue en emisión o en preparación. Prueba cuando esté disponible como vídeo.');
        }
        preDuration = assertDuration(candidate, durationCap, recovery?.requireDuration);
        meta = candidate;
        if (preDuration != null) {
          report.durationSeconds = preDuration;
          console.log(`[${platform}] duration OK pre-download: ${preDuration}s`);
        }
      }

      await startDownload();
      stage = 'download';
      const sourceBudget = sourceBudgetFor(config, r2Ready, preDuration);
      const { hostedDelivery } = sourceBudget;
      const formatSort = providerFormatSort(provider, sourceBudget);
      report.formatSort = formatSort;
      if (recovery && !hostedDelivery && !downloadDeadline) downloadDeadline = Date.now() + 300000;
      const timeLeft = downloadDeadline == null ? undefined : downloadDeadline - Date.now();
      if (timeLeft != null && timeLeft <= 0) break;
      console.log(
        `[${platform}] downloading (${profile.name}) sort=${formatSort}${reuseInfo ? ' source=metadata' : ''}...`
      );
      await downloadRaw(
        resolvedUrl,
        provider,
        path.join(jobDir, `${prefix}.%(ext)s`),
        config,
        (pct) => onProgress(mapRange(pct, 8, 72), 'download'),
        preDuration,
        {
          ...attemptOptions,
          hostedDelivery,
          formatSort,
          infoJsonPath: reuseInfo ? infoJsonPath : null,
          timeoutMs: index > 0 ? Math.min(timeLeft ?? Infinity, 120000) : timeLeft,
        }
      );
      const rawPath = findDownloadedFile(jobDir, prefix);
      const probedDuration = recovery?.requireAudio ? await probeDuration(rawPath, { requireAudio: true }) : null;
      await onProgress(72, 'download');
      report.route = profile.name;
      return { meta: meta || { title: 'media', id: jobId }, rawPath, probedDuration };
    } catch (err) {
      if (err.code === 'MAX_DURATION' || (recovery ? !recovery.shouldRetry(err) : !provider.fetchFallbackMedia)) throw err;
      console.warn(`[${platform}] yt-dlp ${stage} (${profile.name}) failed: ${errorDetail(err)}`);
    }
  }

  await startDownload();
  let got;
  try {
    got = await downloadViaFallbackCandidates({
      provider, resolvedUrl, jobDir, jobId, onProgress, durationCap, knownDuration: preDuration, platform,
      sourceBudget: sourceBudgetFor(config, r2Ready, preDuration),
    });
  } catch (err) {
    if (!recovery || err.code === 'MAX_DURATION') throw err;
    console.warn(`[${platform}] fallback exhausted: ${errorDetail(err)}`);
    throw recovery.exhaustedError(err);
  }
  await onProgress(72, 'download');
  const { fb, rawPath } = got;
  report.route = fb.route || 'fuente-alternativa';
  return {
    meta: {
      title: fb.title || meta?.title || 'media',
      id: fb.id || meta?.id || jobId,
      duration: fb.durationSeconds ?? preDuration,
      description: fb.description || fb.caption || meta?.description || '',
      caption: fb.caption || fb.description || meta?.caption || '',
    },
    rawPath,
    fallbackAnalysis: { hadWatermarkOnly: Boolean(fb.hadWatermarkOnly) },
  };
}

/** Discord embed description hard limit — never invent "…" mid-caption. */
const DISCORD_EMBED_DESCRIPTION_MAX = 4096;

function cleanPostCaption(raw) {
  let text = String(raw || '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!text) return '';
  // Drop media / tracking URLs that usually trail social captions.
  text = text.replace(/\s*https?:\/\/t\.co\/\S+/gi, '');
  text = text.replace(/\s*https?:\/\/(?:pic\.twitter\.com|x\.com|twitter\.com|instagram\.com|fb\.watch)\S*/gi, '');
  text = text.replace(/\s*https?:\/\/\S+/gi, '');
  // yt-dlp often flattens real newlines into 2+ spaces — restore paragraph breaks.
  if (!text.includes('\n') && /[^\S\n]{2,}/.test(text)) {
    text = text.replace(/[^\S\n]{2,}/g, '\n\n');
  } else {
    text = text.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ');
  }
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  // Cap only at Discord's hard limit; do not append "..." / "…".
  if (text.length > DISCORD_EMBED_DESCRIPTION_MAX) {
    text = text.slice(0, DISCORD_EMBED_DESCRIPTION_MAX).trimEnd();
  }
  return text;
}

function looksTruncatedCaption(text) {
  const t = String(text || '').trim();
  return /\.\.\.$/.test(t) || /…$/.test(t);
}

function captionFromMeta(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const fromDescription = cleanPostCaption(meta.description);
  if (fromDescription && !looksTruncatedCaption(fromDescription)) return fromDescription;

  // X/Twitter often exposes the tweet as "User - text" in title when description is URL-only.
  // Titles are frequently cut with "..."; skip those when we already have a better description.
  const titled = cleanPostCaption(meta.title || meta.fulltitle);
  if (!titled) return fromDescription;
  if (looksTruncatedCaption(titled) && fromDescription) return fromDescription;
  if (looksTruncatedCaption(titled)) return ''; // prefer provider.resolveCaption over truncated title
  const stripped = titled.replace(/^.{1,48}?\s+[—–-]\s+/, '').trim();
  if (stripped && stripped.length >= 2 && stripped !== titled) return stripped;
  return titled;
}

async function resolvePostCaption(provider, url, meta, includeDescription) {
  if (!includeDescription) return '';
  if (provider && provider.id === 'spotify') return '';

  // Fallback downloads often stash the post text on meta.caption / meta.description.
  const fromMetaField = cleanPostCaption(
    (meta && (meta.caption || meta.description)) || ''
  );
  if (fromMetaField && !looksTruncatedCaption(fromMetaField)) {
    // Still prefer provider.resolveCaption when it returns a longer/fuller text.
  }

  if (provider && typeof provider.resolveCaption === 'function') {
    try {
      const fromProvider = await provider.resolveCaption(url, meta);
      const cleaned = cleanPostCaption(fromProvider);
      if (cleaned) {
        if (!fromMetaField || cleaned.length >= fromMetaField.length) return cleaned;
      }
    } catch (err) {
      console.warn(`[${provider.id}] resolveCaption: ${err.message || err}`);
    }
  }
  if (fromMetaField) return fromMetaField;
  return captionFromMeta(meta);
}

/**
 * @param {string} url
 * @param {{
 *   onProgress?: (percent: number, stage: string) => void | Promise<void>,
 *   qualityMode?: string,
 *   playlistItem?: number,
 *   mediaKind?: 'video'|'photo',
 *   includeDescription?: boolean,
 *   report?: object,
 * }} [options] report receives duration, source, output and encode facts for the audit log.
 */
async function downloadAndPrepare(url, options = {}) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : async () => {};
  const report = options.report || {};
  const config = getConfig();
  let provider = resolveProviderByUrl(url);
  if (!provider) {
    throw new Error('Plataforma no soportada.');
  }
  const platform = provider.id;
  const includeDescription = Boolean(options.includeDescription);
  // Default auto for every provider unless the user picks calidad
  const qualityMode = normalizeQualityMode(options.qualityMode || 'auto');
  let resolvedUrl = normalizeUrl(url, provider);
  let forceAttachment = false;
  let titleOverride = null;
  const downloadOptions = {
    playlistItem: options.playlistItem,
    mediaKind: options.mediaKind === 'photo' ? 'photo' : 'video',
  };
  const tempRoot = ensureTempDir(config.tempDir);

  scheduleTempCleanup();

  const jobId = randomUUID();
  const jobDir = path.join(tempRoot, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  const cleanup = () => {
    try {
      fs.rmSync(jobDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    await onProgress(2, 'metadata');

    // Optional rewrite (Spotify track → music video CDN / YouTube).
    if (typeof provider.resolveSource === 'function') {
      const source = await provider.resolveSource(resolvedUrl, { run });
      if (!source || !source.sourceUrl) {
        throw new Error('No se pudo resolver el media de origen.');
      }
      resolvedUrl = source.sourceUrl;
      titleOverride = source.title || null;
      forceAttachment = Boolean(source.forceAttachment);
      if (source.downloadMode === 'direct' && source.sourceUrl) {
        // Handled below via synthetic fallback-style download.
        downloadOptions._directSourceUrl = source.sourceUrl;
        downloadOptions._directSourceTitle = source.title || titleOverride;
      }
      if (source.formatProviderId) {
        const formatDonor = resolveProviderById(source.formatProviderId);
        if (formatDonor) {
          provider = {
            ...provider,
            formatSelector: formatDonor.formatSelector.bind(formatDonor),
            formatSort:
              typeof formatDonor.formatSort === 'function'
                ? formatDonor.formatSort.bind(formatDonor)
                : provider.formatSort,
            extraArgs:
              typeof formatDonor.extraArgs === 'function'
                ? formatDonor.extraArgs.bind(formatDonor)
                : provider.extraArgs,
            fetchFallbackMedia:
              typeof formatDonor.fetchFallbackMedia === 'function'
                ? formatDonor.fetchFallbackMedia.bind(formatDonor)
                : provider.fetchFallbackMedia,
            ytdlpRecovery: formatDonor.ytdlpRecovery || provider.ytdlpRecovery,
          };
        }
      }
      report.sourceUrl = resolvedUrl;
      console.log(`[${platform}] resolved source → ${resolvedUrl}`);
    }

    const r2Ready = isR2Configured(config) && !forceAttachment;
    const durationCap = config.maxDurationSeconds;
    console.log(
      `[${platform}] checking duration before download (max ${durationCap}s${r2Ready ? ', R2 long-video ready' : ''})...`
    );
    console.log(`[${platform}] url=${resolvedUrl}`);
    console.log(`[${platform}] qualityMode=${qualityMode}`);
    if (downloadOptions.playlistItem) {
      console.log(
        `[${platform}] carousel item=${downloadOptions.playlistItem} kind=${downloadOptions.mediaKind}`
      );
    }

    let pipeline;
    if (downloadOptions._directSourceUrl) {
      // Spotify (or similar) already gave a direct CDN URL.
      const directUrl = downloadOptions._directSourceUrl;
      const rawPath = path.join(jobDir, `${jobId}.mp4`);
      console.log(`[${platform}] downloading direct source...`);
      await onProgress(8, 'download');
      await downloadDirectUrl(directUrl, rawPath, (dlPct) => {
        onProgress(mapRange(dlPct, 8, 72), 'download');
      });
      await onProgress(72, 'download');
      pipeline = {
        meta: {
          title: downloadOptions._directSourceTitle || titleOverride || 'video',
          id: jobId,
        },
        rawPath,
        fallbackAnalysis: {},
      };
    } else {
      pipeline = await runYtdlpVideoPipeline({
        resolvedUrl,
        provider,
        config,
        downloadOptions,
        r2Ready,
        platform,
        jobDir,
        jobId,
        onProgress,
        report,
      });
    }
    const { meta, rawPath, probedDuration, fallbackAnalysis = {} } = pipeline;
    if (titleOverride) meta.title = titleOverride;

    // Spotify resolves to YouTube; don't paste the YT description as "post text".
    const caption = await resolvePostCaption(provider, url, meta, includeDescription);

    // Photo / image path: no FFmpeg compress, just size-check and return
    if (downloadOptions.mediaKind === 'photo' || isImagePath(rawPath)) {
      const sizeBytes = fs.statSync(rawPath).size;
      if (sizeBytes > config.maxFileSizeBytes) {
        throw new Error(
          `La imagen pesa ${(sizeBytes / 1024 / 1024).toFixed(1)} MB y el máximo es ${config.maxFileSizeMb} MB.`
        );
      }
      await onProgress(95, 'compress');
      report.delivery = 'attachment';
      report.output = { sizeBytes };
      return {
        filePath: rawPath,
        title: meta.title || meta.id || 'foto',
        platform,
        providerLabel: provider.label,
        qualityMode,
        mediaType: 'image',
        sizeBytes,
        durationSeconds: 0,
        hadWatermarkOnly: false,
        caption,
        cleanup,
      };
    }

    const probed = probedDuration ?? await probeDuration(rawPath);
    const needsR2 =
      !forceAttachment && Number.isFinite(probed) && probed > config.r2LongVideoSeconds;

    if (probed > config.maxDurationSeconds) {
      const mins = Math.floor(config.maxDurationSeconds / 60);
      throw new Error(
        `El video dura ${Math.round(probed)}s y el máximo permitido es ${config.maxDurationSeconds}s (~${mins} min).`
      );
    }
    if (needsR2 && !r2Ready) {
      throw new Error(
        `Este vídeo dura más de ${Math.floor(config.r2LongVideoSeconds / 60)} min y requiere Cloudflare R2 (R2_ENABLED) en el servidor.`
      );
    }

    const analysis =
      typeof provider.analyzeMeta === 'function' ? provider.analyzeMeta(meta) || {} : {};
    const hadWatermarkOnly = Boolean(
      fallbackAnalysis.hadWatermarkOnly || analysis.hadWatermarkOnly
    );

    let compressed;
    if (!needsR2) {
      try {
        await onProgress(72, 'compress');
        compressed = await compressToLimit(
          rawPath,
          path.join(jobDir, `${jobId}-out.mp4`),
          config.maxFileSizeBytes,
          (ratio) => onProgress(mapRange(ratio, 72, 95), 'compress'),
          { qualityMode, traceId: options.traceId, report }
        );
        await onProgress(95, 'compress');
      } catch (err) {
        if (!r2Ready || err.code !== 'ATTACHMENT_TOO_LARGE') throw err;
        console.log(`[${platform}] original dimensions exceed the attachment size budget; using R2`);
      }
    }

    if (!compressed) {
      const hostedPath = path.join(jobDir, `${jobId}-hosted.mp4`);
      await onProgress(72, 'compress');
      console.log(`[${platform}] preparing R2 delivery (${probed.toFixed(1)}s, max quality)...`);
      report.delivery = 'r2';
      const prepared = await prepareForHostedDelivery(rawPath, hostedPath, (ratio) => {
        onProgress(mapRange(ratio, 72, 88), 'compress');
      }, { report });
      if (prepared.skipped) {
        console.log(`[${platform}] already Discord-safe — uploading without re-encode`);
      }
      let uploaded;
      if (!options.deferHostedUpload) {
        await onProgress(88, 'upload');
        const key = buildObjectKey(jobId, '.mp4');
        console.log(
          `[${platform}] uploading to R2 key=${key} (${(prepared.sizeBytes / 1024 / 1024).toFixed(1)} MB)...`
        );
        uploaded = await uploadFile(config, prepared.outputPath, key, {
          contentType: 'video/mp4',
          onProgress: (pct) => onProgress(mapRange(pct, 88, 97), 'upload'),
        });
        await onProgress(97, 'upload');
        if (uploaded.fifo && uploaded.fifo.removed > 0) {
          console.log(`[r2-fifo] evicted ${uploaded.fifo.removed} older object(s) after upload`);
        }
      }

      return {
        filePath: uploaded ? null : prepared.outputPath,
        publicUrl: uploaded?.publicUrl ?? null,
        r2Key: uploaded?.key,
        delivery: 'r2',
        title: meta.title || meta.id || 'video',
        platform,
        providerLabel: provider.label,
        qualityMode,
        mediaType: 'video',
        sizeBytes: uploaded?.sizeBytes ?? prepared.sizeBytes,
        durationSeconds: prepared.durationSeconds,
        hadWatermarkOnly,
        caption,
        cleanup,
      };
    }

    report.delivery = 'attachment';
    return {
      filePath: compressed.outputPath,
      publicUrl: null,
      delivery: 'attachment',
      title: meta.title || meta.id || 'video',
      platform,
      providerLabel: provider.label,
      qualityMode,
      mediaType: 'video',
      sizeBytes: compressed.sizeBytes,
      durationSeconds: compressed.durationSeconds,
      hadWatermarkOnly,
      caption,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

module.exports = {
  downloadAndPrepare,
  fetchMetadata,
  listMediaChoices,
  providerFormatSelector,
  providerFormatSort,
  sourceBudgetFor,
  parseDumpJson,
  normalizeUrl,
};
