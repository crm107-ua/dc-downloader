/**
 * Plain-language explanation of an uncontrolled failure, written by a cheap model on
 * OpenRouter. It only describes what happened; it never fixes or retries anything.
 * Any problem (no key, timeout, HTTP error, empty answer) returns null and the caller
 * shows its usual message.
 */
const { classifyDownloadError } = require('../utils/downloadError');

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
const DEFAULT_TIMEOUT_MS = 6000;
const MAX_DETAIL_CHARS = 600;
const MAX_ANSWER_CHARS = 400;
const CACHE_SIZE = 100;

const SYSTEM_PROMPT = [
  'Eres el asistente de un bot de Discord que descarga vídeos de redes sociales.',
  'Recibes un error técnico interno de una petición que ha fallado.',
  'Explícale al usuario en español, en 1 o 2 frases cortas (máximo 35 palabras), qué ha pasado y,',
  'solo si tiene sentido, qué puede hacer él (probar otro enlace, reintentar más tarde, comprobar que la publicación es pública).',
  'No propongas arreglos técnicos, no nombres herramientas internas (yt-dlp, FFmpeg, códigos, rutas),',
  'no inventes causas que el error no indique y no prometas nada.',
  'Si el error no es claro, di que ha fallado algo inesperado y que lo intente más tarde.',
  'Responde solo con el mensaje, sin saludos ni formato.',
].join(' ');

const STAGES = {
  queued: 'esperar turno',
  metadata: 'leer la publicación',
  download: 'descargar',
  compress: 'preparar el vídeo',
  r2Upload: 'subir el vídeo largo',
  discord: 'enviar a Discord',
};

/** Keeps the error text only: no URLs, file paths, long ids or tokens reach the model. */
function sanitizeErrorDetail(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, '<enlace>')
    .replace(/(?:[A-Za-z]:)?(?:[\\/][\w.@+-]+){2,}/g, '<ruta>')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '<id>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DETAIL_CHARS);
}

function describeFailure({ provider, stage, detail }) {
  return [
    `Plataforma: ${provider || 'desconocida'}.`,
    `Fase: ${STAGES[stage] || stage || 'desconocida'}.`,
    `Error: ${detail}`,
  ].join(' ');
}

function createErrorExplainer({
  apiKey,
  model = DEFAULT_MODEL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cache = new Map();

  async function explain({ provider, stage, error }) {
    if (!apiKey) return null;
    const detail = sanitizeErrorDetail(error);
    if (!detail) return null;
    const prompt = describeFailure({ provider, stage, detail });
    if (cache.has(prompt)) return { text: cache.get(prompt), model, ms: 0, cached: true };

    const started = Date.now();
    try {
      const res = await fetchImpl(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'dc-downloader',
        },
        body: JSON.stringify({
          model,
          max_tokens: 120,
          temperature: 0.2,
          reasoning: { enabled: false },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        console.warn(`[explicacion] OpenRouter respondió ${res.status} model=${model}`);
        return null;
      }
      const body = await res.json();
      const text = String(body?.choices?.[0]?.message?.content || '').trim().slice(0, MAX_ANSWER_CHARS);
      if (!text) return null;
      cache.set(prompt, text);
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
      return { text, model, ms: Date.now() - started, cached: false };
    } catch (err) {
      console.warn(`[explicacion] sin respuesta del modelo (${err?.name || 'error'}) model=${model}`);
      return null;
    }
  }

  return { explain, enabled: Boolean(apiKey), model };
}

let shared;
function sharedExplainer() {
  if (!shared) {
    const { getConfig } = require('../config');
    const { apiKey, model } = getConfig().errorExplainer;
    shared = createErrorExplainer({ apiKey, model });
  }
  return shared;
}

/**
 * Text to show the user for a failed job. Controlled errors keep their curated message;
 * uncontrolled ones get the model's explanation, or `fallback` (default: the cleaned error)
 * if it is unavailable. Records `explicacion=ia|fallback` on the job audit.
 */
async function explainFailure(err, { provider, stage, audit, fallback, explainer = sharedExplainer() } = {}) {
  const raw = err && err.message ? err.message : String(err || '');
  const { message, known } = classifyDownloadError(raw, err?.code);
  if (known) return message;
  const answer = await explainer.explain({ provider, stage, error: message });
  audit?.annotate(answer
    ? { explicacion: 'ia', modelo_ia: answer.model, ia_ms: answer.ms }
    : { explicacion: 'fallback' });
  return answer ? answer.text : (fallback ?? message);
}

module.exports = {
  DEFAULT_MODEL,
  SYSTEM_PROMPT,
  createErrorExplainer,
  describeFailure,
  explainFailure,
  sanitizeErrorDetail,
};
