const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  compressToLimit,
  createPaceGuard,
  rescuePresetFor,
  run,
} = require('../src/services/compressor');

test('a too-slow pass is rescued only by a preset that can finish in time', () => {
  // veryfast projected at 1.1× the budget: superfast (1.4×) is enough.
  assert.equal(rescuePresetFor(1, 110000, 100000), 'superfast');
  // 1.5× the budget needs ultrafast (2×).
  assert.equal(rescuePresetFor(1, 150000, 100000), 'ultrafast');
  // 3× the budget (a 4K/AV1 source): no preset makes it, fail now.
  assert.equal(rescuePresetFor(1, 300000, 100000), null);
  // Already at the fastest preset, or no measured pace.
  assert.equal(rescuePresetFor(2, 110000, 100000), null);
  assert.equal(rescuePresetFor(1, null, 100000), null);
});

test('the pace guard aborts as soon as the projection exceeds the budget', () => {
  let clock = 0;
  const guard = createPaceGuard(100, 90000, { now: () => clock, warmupMs: 10000 });
  // 5 % done after 5 s would finish in 100 s, but it is still warming up.
  clock = 5000;
  guard.onStdout('out_time_us=5000000\nprogress=continue\n');
  assert.equal(guard.signal.aborted, false);
  // 10 % after 20 s → 200 s projected against a 90 s budget.
  clock = 20000;
  guard.onStdout('out_time_us=10000000\nprogress=continue\n');
  assert.equal(guard.signal.aborted, true);
  assert.equal(guard.signal.reason.code, 'ENCODE_TOO_SLOW');
  assert.equal(Math.round(guard.signal.reason.projectedMs), 200000);
  assert.match(guard.signal.reason.message, /demasiado pesado.*≈200 s estimados; máximo 90 s/);
});

test('the pace guard lets an encode on pace finish', () => {
  let clock = 0;
  const guard = createPaceGuard(100, 90000, { now: () => clock, warmupMs: 10000 });
  for (let second = 10; second <= 40; second += 10) {
    clock = second * 1000;
    // 2 s of media per second of encoding → 50 s projected.
    guard.onStdout(`out_time_us=${second * 2 * 1e6}\n`);
  }
  assert.equal(guard.signal.aborted, false);
  assert.equal(Math.round(guard.projection()), 50000);
});

const sleeper = ['-e', 'setTimeout(() => {}, 30000)'];

test('run() kills the process and rejects with the abort reason', async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(Object.assign(new Error('lento'), { code: 'ENCODE_TOO_SLOW' })), 100);
  await assert.rejects(run(process.execPath, sleeper, { signal: controller.signal }), { code: 'ENCODE_TOO_SLOW' });
  assert.ok(Date.now() - started < 5000);
  await assert.rejects(run(process.execPath, sleeper, { signal: AbortSignal.abort(new Error('ya')) }), /ya/);
});

test('run() marks timeouts with ETIMEDOUT', async () => {
  await assert.rejects(run(process.execPath, sleeper, { timeoutMs: 200 }), { code: 'ETIMEDOUT' });
});

test('compressToLimit reports source, output and encode facts for the audit log', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-guard-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.mp4');
  await run('ffmpeg', [
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '2', '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', input,
  ]);

  const report = {};
  const result = await compressToLimit(input, path.join(dir, 'out.mp4'), 200 * 1024, null, { report });
  assert.ok(result.sizeBytes <= 200 * 1024);
  assert.equal(report.durationSeconds, result.durationSeconds);
  assert.deepEqual(
    { width: report.source.width, height: report.source.height, codec: report.source.codec, fps: report.source.fps },
    { width: 640, height: 360, codec: 'mpeg4', fps: 25 }
  );
  assert.equal(report.encode.mode, 'encode');
  assert.equal(report.encode.preset, 'veryfast');
  assert.equal(report.encode.attempt, 1);
  assert.ok(report.encode.videoKbps > 0 && report.encode.elapsedMs > 0);
  assert.equal(report.output.sizeBytes, result.sizeBytes);
  assert.equal(report.output.codec, 'h264');

  // An H.264/AAC source under the limit is copied without re-encoding.
  const copied = {};
  await compressToLimit(result.outputPath, path.join(dir, 'copy.mp4'), 200 * 1024, null, { report: copied });
  assert.equal(copied.encode.mode, 'copy');
  assert.equal(copied.source.codec, 'h264');
});
