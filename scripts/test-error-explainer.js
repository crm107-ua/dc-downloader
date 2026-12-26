const assert = require('node:assert/strict');
const { test } = require('node:test');
const { classifyDownloadError, formatDownloadError } = require('../src/utils/downloadError');
const {
  DEFAULT_MODEL,
  createErrorExplainer,
  explainFailure,
  sanitizeErrorDetail,
} = require('../src/services/errorExplainer');

function fakeFetch(reply, calls = []) {
  return async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'number') return { ok: false, status: reply, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: reply } }] }) };
  };
}

function fakeAudit() {
  const fields = {};
  return { fields, annotate: (f) => Object.assign(fields, f) };
}

test('curated and bot-written messages are controlled; the generic fallback is not', () => {
  assert.equal(classifyDownloadError('ERROR: Sign in to confirm you’re not a bot').known, true);
  assert.equal(classifyDownloadError('El video dura 2000s y el máximo permitido es 1800s (~30 min).').known, true);
  assert.equal(classifyDownloadError('lo que sea', 'ENCODE_TOO_SLOW').known, true);
  assert.equal(classifyDownloadError('Plataforma no soportada.').known, true);

  const unknown = classifyDownloadError('ERROR: [twitter] 123: No video could be found in this tweet');
  assert.deepEqual(unknown, { message: '123: No video could be found in this tweet', known: false });
  assert.equal(classifyDownloadError('El archivo descargado no contiene una pista de vídeo válida.').known, false);
  assert.equal(formatDownloadError('ERROR: [twitter] 123: No video could be found in this tweet'),
    '123: No video could be found in this tweet');
});

test('the model never sees URLs, file paths or long ids', () => {
  const clean = sanitizeErrorDetail(
    'fallo en https://cdn.example.com/v.mp4?sig=abc al leer /var/www/html/dc-downloader/tmp/123/raw.mp4 ' +
    'token AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 y C:\\Users\\x\\tmp\\a.mp4'
  );
  assert.doesNotMatch(clean, /https?:|cdn\.example|\/var\/|sig=|AbCdEf|Users/);
  assert.match(clean, /<enlace>.*<ruta>.*<id>.*<ruta>/);
});

test('an uncontrolled failure is explained by the model with provider and stage', async () => {
  const calls = [];
  const explainer = createErrorExplainer({ apiKey: 'k', fetchImpl: fakeFetch('No hay vídeo en ese tuit.', calls) });
  const audit = fakeAudit();
  const text = await explainFailure(new Error('ERROR: [twitter] 1: No video could be found in this tweet'), {
    provider: 'X (Twitter)', stage: 'download', audit, explainer,
  });
  assert.equal(text, 'No hay vídeo en ese tuit.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer k');
  assert.equal(calls[0].body.model, DEFAULT_MODEL);
  assert.equal(calls[0].body.messages[1].content,
    'Plataforma: X (Twitter). Fase: descargar. Error: 1: No video could be found in this tweet');
  assert.equal(audit.fields.explicacion, 'ia');
  assert.equal(audit.fields.modelo_ia, DEFAULT_MODEL);
});

test('controlled failures keep their message and never call the model', async () => {
  const calls = [];
  const explainer = createErrorExplainer({ apiKey: 'k', fetchImpl: fakeFetch('x', calls) });
  const err = Object.assign(new Error('El vídeo pesa 30 MB con sus dimensiones originales.'), { code: 'ATTACHMENT_TOO_LARGE' });
  assert.equal(await explainFailure(err, { explainer }), err.message);
  assert.equal(calls.length, 0);
});

test('without key, on HTTP error, timeout or empty answer the usual message is shown', async () => {
  const err = new Error('yt-dlp no devolvió metadatos.');
  for (const explainer of [
    createErrorExplainer({ apiKey: '', fetchImpl: fakeFetch('x') }),
    createErrorExplainer({ apiKey: 'k', fetchImpl: fakeFetch(502) }),
    createErrorExplainer({ apiKey: 'k', fetchImpl: fakeFetch(Object.assign(new Error('t'), { name: 'TimeoutError' })) }),
    createErrorExplainer({ apiKey: 'k', fetchImpl: fakeFetch('   ') }),
  ]) {
    const audit = fakeAudit();
    assert.equal(await explainFailure(err, { explainer, audit }), 'yt-dlp no devolvió metadatos.');
    assert.equal(audit.fields.explicacion, 'fallback');
    assert.equal(await explainFailure(err, { explainer, fallback: '' }), '');
  }
});

test('repeated failures reuse the cached explanation', async () => {
  const calls = [];
  const explainer = createErrorExplainer({ apiKey: 'k', model: 'm/x', fetchImpl: fakeFetch('Falló algo.', calls) });
  const err = new Error('spawn ffmpeg ENOENT');
  await explainFailure(err, { provider: 'TikTok', stage: 'compress', explainer });
  const audit = fakeAudit();
  assert.equal(await explainFailure(err, { provider: 'TikTok', stage: 'compress', explainer, audit }), 'Falló algo.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, 'm/x');
  assert.equal(audit.fields.ia_ms, 0);
});
