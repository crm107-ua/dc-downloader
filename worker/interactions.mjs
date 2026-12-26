/**
 * Cloudflare Worker: Discord Interactions Endpoint for dc-downloader.
 *
 * Discord sends every interaction here. The Worker verifies the signature and forwards it to
 * the bot through the tunnel (ORIGIN_URL). The bot answers Discord itself through the REST
 * callback, so the Worker returns an empty 202. When the bot does not answer in time, the
 * Worker replies itself: it saves /video and /programar in KV (PENDING) for the bot to process
 * on boot, and tells the user that the server is off.
 *
 * Test mode: while `simulate:<userId>` exists in KV (PUT /simulate/<userId>), that user's
 * commands are handled as if the server were off, and DELETE /simulate/<userId> drains them,
 * so the whole flow can be tested from Discord without stopping the bot.
 *
 * Bindings: PENDING (KV), ORIGIN_URL, DISCORD_PUBLIC_KEY, ORIGIN_SECRET (secret).
 */

export const ORIGIN_TIMEOUT_MS = 2300;
export const QUEUE_TTL_SECONDS = 24 * 60 * 60;
export const MAX_PENDING_PER_USER = 3;
export const MAX_PENDING_TOTAL = 50;
const QUEUED_COMMANDS = new Set(['video', 'programar']);
const EPHEMERAL = 1 << 6;
const PREFIX = 'p:';
const SIMULATE_PREFIX = 'simulate:';
export const SIMULATE_MAX_MINUTES = 60;

const OFF = '🔴 **El servidor está apagado ahora mismo.**';
export const MESSAGES = {
  queued: (name) => `${OFF}\nHe guardado tu \`/${name}\`: se procesará sola en cuanto vuelva a encenderse. `
    + 'Lo que deba salir en el canal saldrá aquí y los avisos privados te llegarán por mensaje directo. '
    + 'La petición se guarda 24 h.',
  userFull: `${OFF}\nYa tienes ${MAX_PENDING_PER_USER} peticiones guardadas. Espera a que vuelva para enviar más.`,
  queueFull: `${OFF}\nLa cola de peticiones guardadas está llena. Vuelve a intentarlo cuando se encienda.`,
  offline: `${OFF}\nVuelve a intentarlo más tarde.`,
  notAcked: '⚠️ El bot no pudo atender esta acción. Vuelve a intentarlo.',
};

const encoder = new TextEncoder();

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** Constant-time comparison of two strings. */
function sameSecret(given, expected) {
  if (!expected || typeof given !== 'string') return false;
  const a = encoder.encode(given);
  const b = encoder.encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i += 1) diff |= (a[i] ?? 0) ^ b[i];
  return diff === 0;
}

async function importDiscordKey(publicKeyHex) {
  const raw = hexToBytes(publicKeyHex);
  try {
    return { key: await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']), algo: { name: 'Ed25519' } };
  } catch {
    // Older Workers runtimes only know the non-standard name.
    const algo = { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' };
    return { key: await crypto.subtle.importKey('raw', raw, algo, false, ['verify']), algo };
  }
}

export async function verifyDiscordRequest(headers, body, publicKeyHex) {
  const signature = headers.get('x-signature-ed25519') || '';
  const timestamp = headers.get('x-signature-timestamp') || '';
  if (!/^[0-9a-f]{128}$/i.test(signature) || !/^\d+$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(publicKeyHex || '')) {
    return false;
  }
  try {
    const { key, algo } = await importDiscordKey(publicKeyHex);
    return await crypto.subtle.verify(algo, key, hexToBytes(signature), encoder.encode(timestamp + body));
  } catch {
    return false;
  }
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json' },
});
const ephemeral = (content) => json({ type: 4, data: { content, flags: EPHEMERAL } });

async function forwardToOrigin(env, headers, body) {
  if (!env.ORIGIN_URL) return { ok: false, reason: 'sin_origen' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ORIGIN_TIMEOUT_MS);
  try {
    const res = await fetch(`${env.ORIGIN_URL}/interactions`, {
      method: 'POST',
      body,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'x-signature-ed25519': headers.get('x-signature-ed25519'),
        'x-signature-timestamp': headers.get('x-signature-timestamp'),
        'x-origin-secret': env.ORIGIN_SECRET,
      },
    });
    if (res.status !== 200) return { ok: false, reason: `http_${res.status}` };
    const data = await res.json().catch(() => ({}));
    return { ok: true, acked: data.acked === true };
  } catch (err) {
    return { ok: false, reason: err?.name === 'AbortError' ? 'timeout' : 'red' };
  } finally {
    clearTimeout(timer);
  }
}

/** Ask the bot to drain the queue now, in case it was only slow and is actually up. */
async function notifyOrigin(env) {
  if (!env.ORIGIN_URL) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    await fetch(`${env.ORIGIN_URL}/drain`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'x-origin-secret': env.ORIGIN_SECRET },
    });
  } catch {
    // The bot is off: it drains on boot.
  } finally {
    clearTimeout(timer);
  }
}

async function listPending(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.PENDING.list({ prefix: PREFIX, cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

const userOf = (interaction) => interaction.member?.user?.id || interaction.user?.id || '';

async function answerWhileOffline(env, ctx, interaction, { notify = true } = {}) {
  const name = interaction.type === 2 ? interaction.data?.name : null;
  if (!name || !QUEUED_COMMANDS.has(name) || !interaction.guild_id || !env.PENDING) {
    return ephemeral(MESSAGES.offline);
  }
  const userId = userOf(interaction);
  const keys = await listPending(env);
  if (keys.some((k) => k.name.endsWith(`:${interaction.id}`))) return ephemeral(MESSAGES.queued(name));
  if (keys.length >= MAX_PENDING_TOTAL) return ephemeral(MESSAGES.queueFull);
  if (keys.filter((k) => k.metadata?.user === userId).length >= MAX_PENDING_PER_USER) {
    return ephemeral(MESSAGES.userFull);
  }
  const queuedAt = Date.now();
  await env.PENDING.put(
    `${PREFIX}${queuedAt}:${interaction.id}`,
    JSON.stringify({ queuedAt, interaction }),
    { expirationTtl: QUEUE_TTL_SECONDS, metadata: { user: userId, command: name } },
  );
  if (notify) ctx.waitUntil(notifyOrigin(env));
  return ephemeral(MESSAGES.queued(name));
}

async function handleDiscord(request, env, ctx) {
  const body = await request.text();
  if (!(await verifyDiscordRequest(request.headers, body, env.DISCORD_PUBLIC_KEY))) {
    return new Response('invalid request signature', { status: 401 });
  }
  let interaction;
  try {
    interaction = JSON.parse(body);
  } catch {
    return new Response('bad request', { status: 400 });
  }
  if (interaction.type === 1) return json({ type: 1 });

  const userId = userOf(interaction);
  if (interaction.type === 2 && userId && env.PENDING && await env.PENDING.get(`${SIMULATE_PREFIX}${userId}`)) {
    // Test mode: behave exactly as with the server off, without waking the bot.
    return answerWhileOffline(env, ctx, interaction, { notify: false });
  }

  const origin = await forwardToOrigin(env, request.headers, body);
  if (origin.ok) {
    // The bot already answered through the REST callback.
    return origin.acked ? new Response(null, { status: 202 }) : ephemeral(MESSAGES.notAcked);
  }
  return answerWhileOffline(env, ctx, interaction);
}

async function handleSimulate(request, env, ctx, url) {
  if (request.method === 'GET' && url.pathname === '/simulate') {
    const page = await env.PENDING.list({ prefix: SIMULATE_PREFIX });
    return json({ users: page.keys.map((k) => ({ user: k.name.slice(SIMULATE_PREFIX.length), expiration: k.expiration })) });
  }
  const userId = url.pathname.slice('/simulate/'.length);
  if (!/^\d{1,25}$/.test(userId)) return new Response('not found', { status: 404 });
  if (request.method === 'PUT') {
    const minutes = Math.min(SIMULATE_MAX_MINUTES, Math.max(1, Math.round(Number(url.searchParams.get('minutes')) || 15)));
    await env.PENDING.put(`${SIMULATE_PREFIX}${userId}`, '1', { expirationTtl: minutes * 60 });
    return json({ user: userId, minutes });
  }
  if (request.method === 'DELETE') {
    await env.PENDING.delete(`${SIMULATE_PREFIX}${userId}`);
    // As if the server came back: the bot takes the saved requests now.
    ctx.waitUntil(notifyOrigin(env));
    return new Response(null, { status: 204 });
  }
  return new Response('not found', { status: 404 });
}

async function handleAdmin(request, env, ctx, url) {
  const auth = request.headers.get('authorization') || '';
  if (!sameSecret(auth.replace(/^Bearer /, ''), env.ORIGIN_SECRET)) {
    return new Response('unauthorized', { status: 401 });
  }
  if (url.pathname === '/simulate' || url.pathname.startsWith('/simulate/')) return handleSimulate(request, env, ctx, url);
  if (request.method === 'GET' && url.pathname === '/pending') {
    const items = [];
    for (const { name } of await listPending(env)) {
      const value = await env.PENDING.get(name, 'json');
      if (value) items.push({ key: name, ...value });
    }
    return json({ items });
  }
  const key = decodeURIComponent(url.pathname.slice('/pending/'.length));
  if (request.method === 'DELETE' && key.startsWith(PREFIX)) {
    await env.PENDING.delete(key);
    return new Response(null, { status: 204 });
  }
  return new Response('not found', { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/interactions') return handleDiscord(request, env, ctx);
    if (['/pending', '/simulate'].includes(url.pathname) || /^\/(pending|simulate)\//.test(url.pathname)) {
      return handleAdmin(request, env, ctx, url);
    }
    return new Response('not found', { status: 404 });
  },
};
