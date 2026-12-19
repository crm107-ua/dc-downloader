const assert = require('node:assert/strict');
const { test } = require('node:test');
const logger = require('../src/utils/logger');
const { createJobAudit, formatFields, redactSignedUrls } = require('../src/utils/audit');
const { enqueue } = require('../src/services/jobQueue');

function capture(t) {
  const lines = { stdout: [], stderr: [] };
  const original = { ...logger.writers };
  logger.writers.stdout = (line) => lines.stdout.push(line);
  logger.writers.stderr = (line) => lines.stderr.push(line);
  t.after(() => Object.assign(logger.writers, original));
  return lines;
}

test('timestamps use Spanish order and the Madrid time zone', () => {
  assert.equal(logger.formatTimestamp(new Date('2026-12-19T11:45:11Z')), '19/12/2026 12:45:11 CET');
  assert.equal(logger.formatTimestamp(new Date('2026-07-19T11:45:11Z')), '19/07/2026 13:45:11 CEST');
});

test('every line carries time, level and the request context', () => {
  const date = new Date('2026-12-19T11:45:11Z');
  assert.equal(
    logger.formatLines('WARN', 'uno\ndos', { req: '42', user: 'carlos' }, date),
    '19/12/2026 12:45:11 CET | WARN  | req=42 user=carlos | uno\n' +
    '19/12/2026 12:45:11 CET | WARN  | req=42 user=carlos | dos'
  );
  assert.equal(logger.formatLines('INFO', 'boot', undefined, date), '19/12/2026 12:45:11 CET | INFO  | boot');
});

test('audit fields are logfmt and skip unknown values', () => {
  assert.equal(
    formatFields({ a: 'x', b: 'dos palabras', c: 'con "comillas"', d: '', e: null, f: undefined, g: 0 }),
    'a=x b="dos palabras" c="con \\"comillas\\"" g=0'
  );
  assert.equal(
    redactSignedUrls('fallo https://rr1.googlevideo.com/videoplayback?expire=1&sig=abc fin'),
    'fallo https://rr1.googlevideo.com/videoplayback?… fin'
  );
});

test('queued jobs keep the request context of the command that enqueued them', async () => {
  const req = () => logger.requestContext.getStore()?.req;
  const first = logger.withRequestContext({ req: 'A' }, () =>
    enqueue(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return req();
    })
  );
  const second = logger.withRequestContext({ req: 'B' }, () => enqueue(async () => req()));
  assert.deepEqual(await Promise.all([first, second]), ['A', 'B']);
});

const interaction = {
  id: '1583526846635442297',
  user: { id: '111', username: 'carlos', globalName: 'Carlos' },
  member: { displayName: 'Carlos R' },
  guild: { name: 'Mi servidor' },
  guildId: '222',
  channel: { name: 'general' },
  channelId: '333',
};

test('a delivered job leaves one complete audit line', (t) => {
  const lines = capture(t);
  const audit = createJobAudit({
    command: 'video',
    interaction,
    provider: { id: 'youtube' },
    url: 'https://www.youtube.com/watch?v=JHS1zcjqcRI',
    flags: { descripcion: false, spoiler: true, programar: null },
  });
  audit.received({ calidad: 'auto' });
  audit.markStage('metadata');
  Object.assign(audit.media, {
    durationSeconds: 30,
    formatSort: 'res:1080,fps:30,vcodec:avc,acodec:m4a',
    route: 'default',
    source: { width: 1080, height: 1920, codec: 'h264', fps: 30, sizeBytes: 12 * 1024 * 1024 },
    output: { width: 1080, height: 1920, codec: 'h264', fps: 30, sizeBytes: 9 * 1024 * 1024 },
    encode: { mode: 'encode', preset: 'veryfast', attempt: 1, attempts: 4, passes: 1, videoKbps: 2500, audioKbps: 128, elapsedMs: 41000 },
    delivery: 'attachment',
  });
  audit.markStage('discord');
  audit.succeed('enviado');

  assert.equal(lines.stderr.length, 0);
  assert.equal(lines.stdout.length, 2);
  assert.match(lines.stdout[0], / \| INFO  \| \[audit\] video\.recibido req=1583526846635442297 usuario=carlos /);
  const done = lines.stdout[1];
  for (const field of [
    '[audit] video.enviado', 'usuario=carlos', 'usuario_id=111', 'nombre="Carlos R"', 'servidor="Mi servidor"',
    'canal=general', 'proveedor=youtube', 'url="https://www.youtube.com/watch?v=JHS1zcjqcRI"', 'flags=spoiler',
    'duracion=30.0s', 'fuente="1080x1920 h264 30fps 3355kbps 12.00MB"', 'salida="1080x1920 h264 30fps 2517kbps 9.00MB"',
    'ratio=1.33x', 'codificacion="x264 veryfast intento=1/4 pasadas=1 objetivo=2628kbps(v2500+a128) 41.0s"',
    'seleccion=res:1080,fps:30,vcodec:avc,acodec:m4a', 'ruta=default', 'entrega=adjunto', 'estado=ok',
  ]) {
    assert.ok(done.includes(field), `falta ${field} en: ${done}`);
  }
  assert.match(done, /tiempos="cola=\d+\.\ds metadatos=\d+\.\ds discord=\d+\.\ds total=\d+\.\ds"/);
  // Closing twice never duplicates the record.
  audit.succeed('enviado');
  assert.equal(lines.stdout.length, 2);
});

test('a failed job records the stage, code and user message, with the raw cause in the error log', (t) => {
  const lines = capture(t);
  const audit = createJobAudit({ command: 'video', interaction, provider: { id: 'youtube' }, url: 'https://youtu.be/x' });
  audit.markStage('compress');
  audit.media.durationSeconds = 235;
  const err = Object.assign(new Error('El vídeo es demasiado pesado para comprimirlo a tiempo en este servidor'), {
    code: 'ENCODE_TOO_SLOW',
  });
  audit.fail('fallido', err, 'El vídeo es demasiado pesado para comprimirlo a tiempo en este servidor');

  assert.equal(lines.stdout.length, 1);
  assert.match(lines.stdout[0], / \| ERROR \| \[audit\] video\.fallido /);
  assert.match(lines.stdout[0], /duracion=3m55s .*estado=error etapa=compresion error_codigo=ENCODE_TOO_SLOW error="El vídeo/);
  assert.equal(lines.stderr.length, 1);
  assert.match(lines.stderr[0], /\| ERROR \| \[video\] fallido etapa=compresion detalle: El vídeo es demasiado pesado/);
});
