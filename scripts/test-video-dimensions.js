const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { compressToLimit, prepareForHostedDelivery, run } = require('../src/services/compressor');

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-dimensions-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function inspect(file) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries',
    'stream=codec_type,codec_name,width,height,sample_aspect_ratio,pix_fmt:stream_side_data=rotation',
    '-of', 'json', file,
  ]);
  const { streams } = JSON.parse(stdout);
  return {
    video: streams.find((stream) => stream.codec_type === 'video'),
    audio: streams.find((stream) => stream.codec_type === 'audio'),
  };
}

test('all attachment quality modes keep a vertical video at 720×1280', async (t) => {
  const dir = await workspace(t);
  const input = path.join(dir, 'vertical.mp4');
  await run('ffmpeg', [
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '1', '-c:v', 'mpeg4', '-q:v', '3', '-c:a', 'aac', input,
  ]);

  const limit = 320 * 1024;
  for (const qualityMode of ['rapida', 'auto', 'alta']) {
    await t.test(qualityMode, async () => {
      const result = await compressToLimit(input, path.join(dir, `${qualityMode}.mp4`), limit, null, { qualityMode });
      const { video, audio } = await inspect(result.outputPath);
      assert.equal(video.codec_name, 'h264');
      assert.equal(video.width, 720);
      assert.equal(video.height, 1280);
      assert.equal(video.sample_aspect_ratio, '1:1');
      assert.equal(audio.codec_name, 'aac');
      assert.ok(result.sizeBytes <= limit);
    });
  }
  await assert.rejects(compressToLimit(input, path.join(dir, 'too-small.mp4'), 1), { code: 'ATTACHMENT_TOO_LARGE' });
});

test('R2 keeps the displayed dimensions and pixel aspect of a rotated video', async (t) => {
  const dir = await workspace(t);
  const input = path.join(dir, 'landscape.mp4');
  const rotated = path.join(dir, 'rotated.mp4');
  await run('ffmpeg', [
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=8',
    '-t', '1', '-vf', 'setsar=4/3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input,
  ]);
  await run('ffmpeg', ['-display_rotation:v:0', '90', '-i', input, '-c', 'copy', rotated]);
  const before = await inspect(rotated);
  assert.equal(Math.abs(before.video.side_data_list[0].rotation), 90);

  const result = await prepareForHostedDelivery(rotated, path.join(dir, 'hosted.mp4'));
  assert.equal(result.skipped, false);
  const { video } = await inspect(result.outputPath);
  assert.equal(video.width, 720);
  assert.equal(video.height, 1280);
  assert.equal(video.sample_aspect_ratio, '3:4');
  assert.equal(video.side_data_list?.some((data) => data.rotation) ?? false, false);
});

test('odd edges get one pixel of padding for H.264 yuv420p', async (t) => {
  const dir = await workspace(t);
  const input = path.join(dir, 'odd.mkv');
  await run('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc=size=321x569:rate=8', '-t', '1', '-c:v', 'ffv1', input]);
  const before = await inspect(input);
  assert.equal(before.video.width, 321);
  assert.equal(before.video.height, 569);

  const result = await compressToLimit(input, path.join(dir, 'even.mp4'), 1024 * 1024, null, { qualityMode: 'rapida' });
  const { video } = await inspect(result.outputPath);
  assert.equal(video.width, 322);
  assert.equal(video.height, 570);
  assert.equal(video.pix_fmt, 'yuv420p');
});
