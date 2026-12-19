const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const youtube = require('../src/providers/youtube');
const { pickFallbackStreams } = youtube._test;

/** The downloader binds compressor functions at load: reload it after mocking them. */
function freshDownloader() {
  delete require.cache[require.resolve('../src/services/downloader')];
  return require('../src/services/downloader');
}

const audio = {
  url: 'https://example.com/audio',
  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
  bitrate: 128000,
};
const video = {
  url: 'https://example.com/video',
  mimeType: 'video/mp4; codecs="avc1.640028"',
  height: 1920,
};
const progressive = {
  url: 'https://example.com/combined',
  type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
  height: 640,
};

test('YouTube prefers a muxed video when it has the same resolution as separate tracks', () => {
  const sameHeightVideo = { ...video, height: progressive.height };
  assert.deepEqual(pickFallbackStreams([audio, sameHeightVideo, progressive]), {
    directUrl: progressive.url,
  });
});

test('YouTube combines separate tracks when they provide a higher resolution', () => {
  assert.deepEqual(pickFallbackStreams([audio, video, progressive]), {
    directUrl: video.url,
    audioUrl: audio.url,
  });
});

test('YouTube pairs adaptive video with audio when there is no muxed format', () => {
  assert.deepEqual(pickFallbackStreams([audio, video]), {
    directUrl: video.url,
    audioUrl: audio.url,
  });
});

test('YouTube rejects a source with only audio or only an adaptive video track', () => {
  assert.equal(pickFallbackStreams([audio]), null);
  assert.equal(pickFallbackStreams([video]), null);
});

test('YouTube fallback keeps the largest stream within the source cap', () => {
  const uhd = { url: 'https://example.com/2160', mimeType: 'video/webm; codecs="av01"', width: 3840, height: 2160 };
  const sd = { url: 'https://example.com/360', mimeType: 'video/mp4; codecs="avc1"', width: 640, height: 360 };
  const vertical = { url: 'https://example.com/v480', mimeType: 'video/mp4; codecs="avc1"', width: 480, height: 854 };
  assert.deepEqual(pickFallbackStreams([audio, uhd, sd, vertical], 480), {
    directUrl: vertical.url,
    audioUrl: audio.url,
  });
  // Nothing within the cap: take the smallest stream above it, never the largest.
  assert.deepEqual(pickFallbackStreams([audio, uhd, { ...sd, width: 1280, height: 720 }], 360), {
    directUrl: sd.url,
    audioUrl: audio.url,
  });
});

test('YouTube picks the source resolution from the delivery budget', () => {
  const { sourceResolutionCap } = youtube._test;
  const attachment = (durationSeconds) => sourceResolutionCap({ durationSeconds, targetBytes: 10 * 1024 * 1024 });
  const hosted = (durationSeconds) =>
    sourceResolutionCap({ durationSeconds, targetBytes: 350 * 1024 * 1024, hostedDelivery: true });
  // Durations of the December 2026 failures (4K/AV1 sources that timed out).
  assert.deepEqual([11, 30, 55, 89, 125, 194, 235, 275, 400].map(attachment), [1080, 1080, 720, 480, 480, 360, 360, 360, 240]);
  assert.deepEqual([600, 1000, 1800].map(hosted), [1080, 720, 480]);
  assert.equal(sourceResolutionCap({}), 720);
  assert.equal(
    youtube.formatSort({ durationSeconds: 235, targetBytes: 10 * 1024 * 1024 }),
    'res:360,fps:30,vcodec:avc,acodec:m4a'
  );
  assert.equal(
    youtube.formatSort({ durationSeconds: 760, targetBytes: 350 * 1024 * 1024, hostedDelivery: true }),
    'res:720,vcodec:avc,acodec:m4a'
  );
});

test('Providers without formatSort keep the default yt-dlp sort', () => {
  const { providerFormatSort, sourceBudgetFor } = freshDownloader();
  assert.equal(providerFormatSort({ id: 'x' }, {}), 'res,vcodec:avc,acodec:m4a');
  const config = { r2LongVideoSeconds: 300, maxFileSizeBytes: 10 * 1024 * 1024 };
  assert.deepEqual(sourceBudgetFor(config, true, 120), {
    durationSeconds: 120, targetBytes: 10 * 1024 * 1024, hostedDelivery: false,
  });
  assert.equal(sourceBudgetFor(config, true, 900).hostedDelivery, true);
  assert.equal(sourceBudgetFor(config, false, 900).hostedDelivery, false);
});

test('Spotify music videos resolved to YouTube use the YouTube budget sort', async (t) => {
  const compressor = require('../src/services/compressor');
  const spotify = require('../src/providers/spotify');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-spotify-test-'));
  const previous = { TEMP_DIR: process.env.TEMP_DIR, R2_ENABLED: process.env.R2_ENABLED };
  process.env.TEMP_DIR = tempDir;
  process.env.R2_ENABLED = '0';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const sorts = [];
  t.mock.method(spotify, 'resolveSource', async () => ({
    sourceUrl: 'https://www.youtube.com/watch?v=hdLyURcsr3c',
    forceAttachment: true,
    downloadMode: 'ytdlp',
    formatProviderId: 'youtube',
  }));
  t.mock.method(compressor, 'run', async (command, args) => {
    if (args.includes('--skip-download')) {
      return { stdout: JSON.stringify({ duration: 210, id: 'hdLyURcsr3c', title: 'mv' }) };
    }
    sorts.push(args[args.indexOf('-S') + 1]);
    fs.writeFileSync(args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4'), 'complete');
  });
  t.mock.method(compressor, 'probeDuration', async () => 210);
  t.mock.method(compressor, 'compressToLimit', async (raw) => ({
    outputPath: raw, sizeBytes: 1, durationSeconds: 210,
  }));
  const report = {};
  const { downloadAndPrepare } = freshDownloader();
  const result = await downloadAndPrepare('https://open.spotify.com/track/6PSFclnJArpyAdCKczoK07', { report });
  assert.deepEqual(sorts, ['res:360,fps:30,vcodec:avc,acodec:m4a']);
  assert.equal(report.formatSort, sorts[0]);
  assert.equal(report.durationSeconds, 210);
  assert.equal(report.sourceUrl, 'https://www.youtube.com/watch?v=hdLyURcsr3c');
  result.cleanup();
});

test('YouTube normalizes a watch link with radio parameters to one video', () => {
  const base = 'https://www.youtube.com/watch?v=Jao12OGf_1k';
  assert.equal(youtube.normalizeUrl(`${base}&list=RDJao12OGf_1k&start_radio=1`), base);
});

test('YouTube retries a failed stream with a checked format and an independent output', async (t) => {
  const compressor = require('../src/services/compressor');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-youtube-test-'));
  const previous = { TEMP_DIR: process.env.TEMP_DIR, R2_ENABLED: process.env.R2_ENABLED };
  process.env.TEMP_DIR = tempDir;
  process.env.R2_ENABLED = '0';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  let metadataCalls = 0;
  let duration = 90;
  const attempts = [];
  t.mock.method(compressor, 'run', async (command, args) => {
    assert.equal(command, 'yt-dlp');
    if (args.includes('--skip-download')) {
      metadataCalls += 1;
      return { stdout: JSON.stringify({ duration, id: 'Jao12OGf_1k', title: 'test' }) };
    }
    const output = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4');
    assert.equal(args[args.indexOf('-f') + 1], 'bv*+ba/b');
    // 90 s into 10 MB ≈ 930 kbps → 480p source, 30 fps and H.264 preferred.
    assert.equal(args[args.indexOf('-S') + 1], 'res:480,fps:30,vcodec:avc,acodec:m4a');
    attempts.push({ args, output });
    if (attempts.length === 1) {
      fs.writeFileSync(`${output}.part`, 'partial');
      throw new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden');
    }
    fs.writeFileSync(output, 'complete');
  });
  t.mock.method(compressor, 'probeDuration', async (file, options) => {
    assert.equal(options.requireAudio, true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'complete');
    return duration;
  });
  t.mock.method(compressor, 'compressToLimit', async (raw) => ({
    outputPath: raw,
    sizeBytes: fs.statSync(raw).size,
    durationSeconds: duration,
  }));
  const { downloadAndPrepare } = freshDownloader();
  const url = 'https://www.youtube.com/watch?v=Jao12OGf_1k&list=RDJao12OGf_1k&start_radio=1';
  const result = await downloadAndPrepare(url);
  assert.equal(result.delivery, 'attachment');
  assert.equal(metadataCalls, 1);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].args.includes('--check-formats'), false);
  assert.ok(attempts[1].args.includes('--check-formats'));
  assert.notEqual(attempts[0].output, attempts[1].output);
  result.cleanup();
  assert.deepEqual(fs.readdirSync(tempDir), []);

  duration = 99999;
  await assert.rejects(downloadAndPrepare(url), { code: 'MAX_DURATION' });
  assert.equal(attempts.length, 2);
  assert.deepEqual(fs.readdirSync(tempDir), []);
});

/** Isolated TEMP_DIR without R2 or cookies for a downloadAndPrepare run. */
function isolatedEnv(t, extra = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-youtube-test-'));
  const values = { TEMP_DIR: tempDir, R2_ENABLED: '0', COOKIES_FILE: '', YOUTUBE_COOKIES_FILE: '', ...extra };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  return tempDir;
}

function mockMediaPipeline(t, compressor, duration) {
  t.mock.method(compressor, 'probeDuration', async () => duration);
  t.mock.method(compressor, 'compressToLimit', async (raw, out, max, progress, options = {}) => {
    if (options.report) options.report.encode = { mode: 'copy', elapsedMs: 1 };
    return { outputPath: raw, sizeBytes: fs.statSync(raw).size, durationSeconds: duration };
  });
}

const BOT_CHECK = "ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies";

test('YouTube downloads from the saved metadata instead of a second extraction', async (t) => {
  const compressor = require('../src/services/compressor');
  const tempDir = isolatedEnv(t);
  const calls = [];
  t.mock.method(compressor, 'run', async (command, args) => {
    calls.push(args);
    if (args.includes('--skip-download')) {
      const target = args[args.indexOf('--print-to-file') + 2];
      assert.equal(args[args.indexOf('--print-to-file') + 1], '%()j');
      assert.ok(target.endsWith('-meta.json'));
      fs.writeFileSync(target, JSON.stringify({ id: 'Jao12OGf_1k', formats: [] }));
      return { stdout: JSON.stringify({ duration: 30, id: 'Jao12OGf_1k', title: 'test' }) };
    }
    const output = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4');
    if (calls.length === 2) {
      // First download: the saved extraction, never the page URL.
      assert.ok(args.includes('--load-info-json'));
      assert.ok(args[args.indexOf('--load-info-json') + 1].endsWith('-meta.json'));
      assert.ok(!args.some((arg) => /^https:\/\/www\.youtube\.com\//.test(arg)));
      throw new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden');
    }
    // Next profile extracts again from the URL.
    assert.equal(args.includes('--load-info-json'), false);
    assert.equal(args.at(-1), 'https://www.youtube.com/watch?v=Jao12OGf_1k');
    fs.writeFileSync(output, 'complete');
  });
  mockMediaPipeline(t, compressor, 30);
  const report = {};
  const { downloadAndPrepare } = freshDownloader();
  const result = await downloadAndPrepare('https://youtu.be/Jao12OGf_1k', { report });
  assert.equal(calls.length, 3);
  assert.equal(report.route, 'checked-formats');
  result.cleanup();
  assert.deepEqual(fs.readdirSync(tempDir), []);
});

test('YouTube profiles add the account route only when its cookie file exists', (t) => {
  const names = (config) => youtube.ytdlpRecovery.profiles(config).map((profile) => profile.name);
  assert.deepEqual(names({}), ['default', 'checked-formats', 'alternate-clients']);
  const alternate = youtube.ytdlpRecovery.profiles({})[2];
  assert.deepEqual(alternate.args, ['--extractor-args', 'youtube:player_client=tv_downgraded,android_vr']);
  const account = youtube.ytdlpRecovery.profiles({ youtubeCookiesFile: '/srv/yt.txt' }).at(-1);
  assert.deepEqual(account, { name: 'account-cookies', args: ['--cookies', '/srv/yt.txt'] });

  const { getConfig } = require('../src/config');
  isolatedEnv(t, { YOUTUBE_COOKIES_FILE: path.join(os.tmpdir(), 'no-such-youtube-cookies.txt') });
  assert.equal(getConfig().youtubeCookiesFile, '');
  assert.equal(getConfig().youtubeCookiesMissing, true);
});

test('A bot check on every anonymous route ends on the account route', async (t) => {
  const compressor = require('../src/services/compressor');
  const cookieDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cookies-'));
  const cookieFile = path.join(cookieDir, 'youtube-cookies.txt');
  fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n');
  t.after(() => fs.rmSync(cookieDir, { recursive: true, force: true }));
  const tempDir = isolatedEnv(t, { YOUTUBE_COOKIES_FILE: cookieFile });
  const metadataClients = [];
  t.mock.method(compressor, 'run', async (command, args) => {
    const withAccount = args.includes('--cookies');
    if (args.includes('--skip-download')) {
      metadataClients.push(withAccount ? 'account' : args.some((arg) => arg.includes('player_client=')) ? 'alternate' : 'default');
      if (!withAccount) throw new Error(BOT_CHECK);
      assert.equal(args[args.indexOf('--cookies') + 1], cookieFile);
      fs.writeFileSync(args[args.indexOf('--print-to-file') + 2], '{"id":"abc"}');
      return { stdout: JSON.stringify({ duration: 20, id: 'abc', title: 'test' }) };
    }
    assert.ok(withAccount && args.includes('--load-info-json'));
    fs.writeFileSync(args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4'), 'complete');
  });
  mockMediaPipeline(t, compressor, 20);
  const report = {};
  const { downloadAndPrepare } = freshDownloader();
  const result = await downloadAndPrepare('https://www.youtube.com/watch?v=abc', { report });
  assert.deepEqual(metadataClients, ['default', 'default', 'alternate', 'account']);
  assert.equal(report.route, 'account-cookies');
  result.cleanup();
  assert.deepEqual(fs.readdirSync(tempDir), []);
});

test('Innertube fallback sends the headers of each app client and skips a bot check', async (t) => {
  const players = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const body = JSON.parse(init.body);
    players.push({ headers: init.headers, client: body.context.client });
    if (body.context.client.clientName === 'VISIONOS') {
      return Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" } });
    }
    return Response.json({
      playabilityStatus: { status: 'OK' },
      videoDetails: { title: 'clip', lengthSeconds: '42' },
      streamingData: { formats: [{ ...progressive, url: 'https://rr1.googlevideo.com/videoplayback?id=1' }] },
    });
  });
  const hit = await youtube.fetchFallbackMedia('https://www.youtube.com/watch?v=abcdefghijk', {
    sourceBudget: { durationSeconds: 42, targetBytes: 10 * 1024 * 1024 },
  });
  assert.equal(hit.route, 'innertube-android_vr');
  assert.equal(hit.durationSeconds, 42);
  const vr = youtube._test.INNERTUBE_CLIENTS.find((client) => client.name === 'ANDROID_VR');
  assert.deepEqual(hit.requestHeaders, { 'User-Agent': vr.userAgent });
  assert.deepEqual(players.map((call) => call.client.clientName), ['VISIONOS', 'ANDROID_VR']);
  for (const call of players) {
    const client = youtube._test.INNERTUBE_CLIENTS.find((entry) => entry.name === call.client.clientName);
    assert.equal(call.headers['User-Agent'], client.userAgent);
    assert.equal(call.headers['X-YouTube-Client-Name'], String(client.number));
    assert.equal(call.client.clientVersion, client.version);
  }
});
