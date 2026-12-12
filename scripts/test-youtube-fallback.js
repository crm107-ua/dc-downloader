const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const youtube = require('../src/providers/youtube');
const { pickFallbackStreams } = youtube._test;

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
    assert.equal(args[args.indexOf('-S') + 1], 'res,vcodec:avc,acodec:m4a');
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
  const { downloadAndPrepare } = require('../src/services/downloader');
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
