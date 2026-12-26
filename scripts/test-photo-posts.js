const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tiktok = require('../src/providers/tiktok');
const { FFMPEG_BIN, FFPROBE_BIN } = require('../src/utils/bins');

const PHOTO_URL = 'https://vm.tiktok.com/ZN8qk3tgM/';
const UNSUPPORTED = 'ERROR: Unsupported URL: https://www.tiktok.com/@tanartfact/photo/7689719350751792397';

function ffmpeg(args) {
  const result = spawnSync(FFMPEG_BIN, ['-v', 'error', '-y', ...args]);
  if (result.status !== 0) throw new Error(String(result.error || result.stderr));
}

function probe(file) {
  const result = spawnSync(FFPROBE_BIN, [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file,
  ], { encoding: 'utf8' });
  return JSON.parse(result.stdout);
}

/** Two portrait photos of different sizes, a square one and the post's music. */
function makeAssets(dir) {
  const assets = {
    first: path.join(dir, 'first.jpeg'),
    second: path.join(dir, 'second.jpeg'),
    third: path.join(dir, 'third.jpeg'),
    music: path.join(dir, 'music.m4a'),
  };
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=721x961', '-frames:v', '1', assets.first]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=540x720', '-frames:v', '1', assets.second]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=800x800', '-frames:v', '1', assets.third]);
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=60', '-c:a', 'aac', assets.music]);
  return assets;
}

function tikwmPayload(images, music = 'https://v16-ies-music.tiktokcdn-us.com/music.m4a') {
  return {
    code: 0,
    data: { id: '7689719350751792397', title: "It's just so peaceful", duration: 0, play: music, wmplay: music, music, images },
  };
}

function setup(t, payload, files) {
  const compressor = require('../src/services/compressor');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-photo-test-'));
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
  const realRun = compressor.run;
  const ytdlpCalls = [];
  t.mock.method(compressor, 'run', async (command, args, options) => {
    if (command === 'yt-dlp') {
      ytdlpCalls.push(args);
      throw new Error(`yt-dlp exited with code 1: ${UNSUPPORTED}`);
    }
    return realRun(command, args, options);
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const href = String(url);
    if (href.startsWith('https://www.tikwm.com/api/')) return Response.json(payload);
    const file = files[href];
    if (!file) return new Response('not found', { status: 404 });
    const body = fs.readFileSync(file);
    return new Response(body, { headers: { 'content-length': String(body.length) } });
  });
  delete require.cache[require.resolve('../src/services/downloader')];
  const { downloadAndPrepare } = require('../src/services/downloader');
  return { downloadAndPrepare, tempDir, ytdlpCalls };
}

test('TikTok photo posts never pass the background music off as the video', async (t) => {
  const image = 'https://p16-common-sign.tiktokcdn-us.com/photo~tplv-photomode-image.jpeg?x-expires=1';
  t.mock.method(globalThis, 'fetch', async () => Response.json(tikwmPayload([image])));
  assert.deepEqual(await tiktok.fetchFallbackMedia(PHOTO_URL), {
    directUrl: image,
    mediaKind: 'image',
    title: "It's just so peaceful",
    id: '7689719350751792397',
  });

  const images = [image, `${image}2`];
  t.mock.method(globalThis, 'fetch', async () => Response.json(tikwmPayload(images)));
  const slideshow = await tiktok.fetchFallbackMedia(PHOTO_URL);
  assert.deepEqual(slideshow.images, images);
  assert.equal(slideshow.audioUrl, 'https://v16-ies-music.tiktokcdn-us.com/music.m4a');
  assert.equal(slideshow.directUrl, undefined);

  // Regular clips keep the no-watermark stream.
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 0,
    data: { id: '1', title: 'clip', duration: 12, play: 'https://v16m.tiktokcdn.com/play.mp4', wmplay: 'https://v16m.tiktokcdn.com/wm.mp4' },
  }));
  const clip = await tiktok.fetchFallbackMedia('https://www.tiktok.com/@a/video/1');
  assert.equal(clip.directUrl, 'https://v16m.tiktokcdn.com/play.mp4');
  assert.equal(clip.durationSeconds, 12);
});

test('A TikTok post with one photo is delivered as that image', async (t) => {
  const assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-photo-assets-'));
  t.after(() => fs.rmSync(assetsDir, { recursive: true, force: true }));
  const assets = makeAssets(assetsDir);
  const image = 'https://p16-common-sign.tiktokcdn-us.com/photo~tplv-photomode-image.jpeg?x-expires=1';
  const { downloadAndPrepare, tempDir, ytdlpCalls } = setup(t, tikwmPayload([image]), {
    [image]: assets.first,
  });
  const report = {};
  const result = await downloadAndPrepare(PHOTO_URL, { report });
  assert.ok(ytdlpCalls.length >= 1, 'yt-dlp se prueba antes del respaldo');
  assert.equal(result.mediaType, 'image');
  assert.match(result.filePath, /\.jpeg$/);
  assert.deepEqual(fs.readFileSync(result.filePath), fs.readFileSync(assets.first));
  assert.equal(report.delivery, 'attachment');
  result.cleanup();
  assert.deepEqual(fs.readdirSync(tempDir), []);
});

test('A TikTok post with several photos becomes an MP4 with its music', async (t) => {
  const assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-photo-assets-'));
  t.after(() => fs.rmSync(assetsDir, { recursive: true, force: true }));
  const assets = makeAssets(assetsDir);
  const images = ['first', 'second', 'third'].map((name) => `https://p16-common-sign.tiktokcdn-us.com/${name}.jpeg?x=1`);
  const music = 'https://v16-ies-music.tiktokcdn-us.com/music.m4a';
  const { downloadAndPrepare, tempDir } = setup(t, tikwmPayload(images, music), {
    [images[0]]: assets.first,
    [images[1]]: assets.second,
    [images[2]]: assets.third,
    [music]: assets.music,
  });
  const report = {};
  const result = await downloadAndPrepare(PHOTO_URL, { report });
  assert.equal(result.mediaType, 'video');
  assert.ok(Math.abs(result.durationSeconds - 9) < 0.3, `duración ${result.durationSeconds}`);
  const info = probe(result.filePath);
  const video = info.streams.find((stream) => stream.codec_type === 'video');
  // Canvas of the first photo, rounded down to even sides for yuv420p.
  assert.deepEqual([video.codec_name, video.width, video.height], ['h264', 720, 960]);
  assert.ok(info.streams.some((stream) => stream.codec_type === 'audio'), 'falta la música');
  assert.ok(Math.abs(Number(info.format.duration) - 9) < 0.3);
  assert.ok(result.sizeBytes <= 10 * 1024 * 1024);
  assert.equal(report.route, 'fuente-alternativa');
  // Only the delivered MP4 is left in the job directory.
  assert.deepEqual(fs.readdirSync(path.dirname(result.filePath)).filter((name) => !name.endsWith('.mp4')), []);
  result.cleanup();
  assert.deepEqual(fs.readdirSync(tempDir), []);
});
