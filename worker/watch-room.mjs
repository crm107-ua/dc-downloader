/**
 * «Ver juntos» rooms: one Durable Object per room keeps the playback state, the chat and the
 * viewers' WebSockets (hibernation API, so idle rooms cost nothing). Everyone controls playback;
 * the room broadcasts each change with the server time so every player computes the same position.
 *
 * Routes (see worker/watch.mjs):
 *   POST /rooms           Bearer ORIGIN_SECRET · creates a room for a video the bot just posted
 *   GET  /w/<id>          the watch page (watch-page.html with the room injected)
 *   GET  /w/<id>/ws       WebSocket into the room
 *
 * When the room was created with `notify` (the Discord message that holds the button) and the
 * Worker has NOTIFY_URL, every change in the number of people is POSTed to the bot
 * (Bearer ORIGIN_SECRET), which updates the button label. On expiry it reports `expired`.
 */
export const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_VIEWERS = 50;
export const CHAT_HISTORY = 80;
export const MAX_CHAT_CHARS = 300;
export const MAX_NAME_CHARS = 24;
export const MAX_MESSAGE_BYTES = 2048;
export const REACTIONS = ['😂', '🔥', '😮', '❤️', '👏', '💀'];
export const COLORS = ['#8b93ff', '#ff7a93', '#3ddc97', '#ffb547', '#4cc9f0', '#c77dff', '#ff8c5a', '#a3e635'];
// [burst, refill per second] per socket
const LIMITS = { control: [6, 2], chat: [5, 1], react: [10, 4] };
const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
const SNOWFLAKE = /^\d{17,20}$/;
const NOTIFY_TIMEOUT_MS = 3000;
// The page's libraries (fonts, icons, avatars, emoji picker), pinned versions on jsDelivr.
const CDN = 'https://cdn.jsdelivr.net';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function base64url(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomId(bytes = 16) {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** One line of plain text: no control characters, collapsed spaces, at most `max` characters. */
export function cleanText(value, max) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(text).slice(0, max).join('').trim();
}

function httpsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export function sanitizeMeta(input, now) {
  const videoUrl = httpsUrl(input?.videoUrl);
  if (!videoUrl) throw new Error('videoUrl debe ser una URL https');
  const duration = Number(input.duration);
  const requested = Number(input.expiresAt);
  const expiresAt = Math.min(now + ROOM_TTL_MS, requested > now ? requested : Infinity);
  const notify = SNOWFLAKE.test(input.notify?.channelId) && SNOWFLAKE.test(input.notify?.messageId)
    ? { channelId: input.notify.channelId, messageId: input.notify.messageId }
    : null;
  return {
    title: cleanText(input.title, 200) || 'Vídeo',
    provider: cleanText(input.provider, 40),
    requester: cleanText(input.requester, 60),
    avatar: httpsUrl(input.avatar),
    sourceUrl: httpsUrl(input.sourceUrl),
    videoUrl,
    duration: duration > 0 && duration < 86400 ? duration : null,
    spoiler: input.spoiler === true,
    notify,
    createdAt: now,
    expiresAt,
  };
}

function roomStub(env, id) {
  return env.ROOMS.get(env.ROOMS.idFromName(id));
}

const SECURITY_HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'no-store',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/** The page with the room embedded as JSON, behind a nonce-based CSP. */
export function renderPage(page, meta, origin, status = 200) {
  const nonce = randomId(16);
  const data = JSON.stringify(meta ?? null)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const html = page.replaceAll('__NONCE__', nonce).replace('__ROOM__', () => data);
  const host = new URL(origin).host;
  // Scripts: only the page's own (nonce) and the pinned libraries on jsDelivr.
  // Styles allow inline because the emoji picker styles its shadow DOM inline;
  // every user-supplied string is rendered with textContent, never as HTML.
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${CDN}`,
    `style-src 'unsafe-inline' ${CDN}`,
    `font-src ${CDN}`,
    'img-src https: data:',
    'media-src https: blob:',
    `connect-src 'self' wss://${host} ${CDN}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp, ...SECURITY_HEADERS },
  });
}

export async function handleRequest(request, env, page, now = Date.now) {
  const url = new URL(request.url);

  if (url.pathname === '/rooms') {
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!safeEqual(token, env.ORIGIN_SECRET || '')) return json({ error: 'unauthorized' }, 401);
    let meta;
    try {
      meta = sanitizeMeta(await request.json(), now());
    } catch (err) {
      return json({ error: err instanceof SyntaxError ? 'invalid json' : err.message }, 400);
    }
    const id = randomId();
    const created = await roomStub(env, id).fetch('https://room/init', {
      method: 'POST',
      body: JSON.stringify({ ...meta, id }),
    });
    if (!created.ok) return json({ error: 'room not created' }, 502);
    // The bot may create rooms on workers.dev; the link always points at the public domain.
    const base = /^https:\/\/[a-z0-9.-]+$/i.test(env.PUBLIC_URL || '') ? env.PUBLIC_URL : url.origin;
    return json({ id, url: `${base}/w/${id}`, expiresAt: meta.expiresAt }, 201);
  }

  const match = url.pathname.match(/^\/w\/([^/]+)(\/ws)?\/?$/);
  if (!match || !ROOM_ID.test(match[1])) return renderPage(page, null, url.origin, 404);
  const stub = roomStub(env, match[1]);

  if (match[2]) {
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Forbidden', { status: 403 });
    return stub.fetch(new Request('https://room/ws', request));
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  const res = await stub.fetch('https://room/meta');
  const meta = res.ok ? await res.json() : null;
  return renderPage(page, meta, url.origin, meta ? 200 : 404);
}

export class WatchRoom {
  constructor(ctx, env, now = Date.now, fetchImpl = (...args) => fetch(...args)) {
    this.ctx = ctx;
    this.env = env;
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.limits = new WeakMap();
    this.notified = 0;
    this.seq = 0;
    // Sockets already leaving: the platform keeps them in getWebSockets() until their close
    // handler ends, so two people leaving together would otherwise count each other.
    this.gone = new WeakSet();
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get('meta')) || null;
      this.playback = (await ctx.storage.get('playback')) || { playing: false, position: 0, at: now(), by: null };
      this.chat = (await ctx.storage.get('chat')) || [];
    });
  }

  live() {
    return Boolean(this.meta) && this.meta.expiresAt > this.now();
  }

  async fetch(request) {
    await this.ready;
    const { pathname } = new URL(request.url);
    if (pathname === '/init' && request.method === 'POST') {
      if (this.meta) return json({ error: 'exists' }, 409);
      this.meta = await request.json();
      this.playback = { playing: false, position: 0, at: this.now(), by: null };
      this.chat = [];
      await this.ctx.storage.put({ meta: this.meta, playback: this.playback, chat: this.chat });
      await this.ctx.storage.setAlarm(this.meta.expiresAt);
      return json({ ok: true }, 201);
    }
    if (!this.live()) return json({ error: 'gone' }, 404);
    if (pathname === '/meta') {
      const { notify, ...meta } = this.meta;
      return json(meta);
    }
    if (pathname === '/ws') {
      if (this.ctx.getWebSockets().length >= MAX_VIEWERS) return json({ error: 'full' }, 429);
      const [client, server] = Object.values(new WebSocketPair());
      this.accept(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: 'not found' }, 404);
  }

  accept(ws) {
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment({ id: randomId(9), name: null, color: null });
  }

  /** Where the video is now, clamped to its length. */
  position(at = this.now()) {
    const p = this.playback;
    let position = p.position + (p.playing ? (at - p.at) / 1000 : 0);
    if (this.meta?.duration) position = Math.min(position, this.meta.duration);
    return Math.max(0, position);
  }

  snapshot() {
    const now = this.now();
    const position = this.position(now);
    const ended = this.playback.playing && this.meta?.duration && position >= this.meta.duration;
    return { playing: ended ? false : this.playback.playing, position, at: now, by: this.playback.by };
  }

  viewers(exclude) {
    const list = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude || this.gone.has(ws)) continue;
      const who = ws.deserializeAttachment();
      if (who?.name) list.push({ id: who.id, name: who.name, color: who.color });
    }
    return list;
  }

  send(ws, message) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // The socket is closing; its close handler updates the others.
    }
  }

  broadcast(message, exclude) {
    const data = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude || this.gone.has(ws) || !ws.deserializeAttachment()?.name) continue;
      try {
        ws.send(data);
      } catch {
        // Same as above.
      }
    }
  }

  allow(ws, kind) {
    const [burst, rate] = LIMITS[kind];
    const now = this.now();
    let buckets = this.limits.get(ws);
    if (!buckets) this.limits.set(ws, (buckets = {}));
    const bucket = (buckets[kind] ||= { tokens: burst, at: now });
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * rate);
    bucket.at = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  nextColor() {
    const used = new Map(COLORS.map((color) => [color, 0]));
    for (const viewer of this.viewers()) used.set(viewer.color, (used.get(viewer.color) || 0) + 1);
    return [...used.entries()].sort((a, b) => a[1] - b[1])[0][0];
  }

  async webSocketMessage(ws, raw) {
    await this.ready;
    if (!this.live()) {
      ws.close(4404, 'gone');
      return;
    }
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE_BYTES) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    const who = ws.deserializeAttachment() || {};
    switch (message?.type) {
      case 'ping':
        return this.send(ws, { type: 'pong', t: Number(message.t) || 0, now: this.now() });
      case 'join':
        return this.join(ws, who, message);
      case 'control':
        return who.name ? this.control(ws, who, message) : undefined;
      case 'chat':
        return who.name ? this.say(ws, who, message) : undefined;
      case 'react':
        return who.name ? this.react(ws, who, message) : undefined;
      default:
        return undefined;
    }
  }

  join(ws, who, message) {
    const first = !who.name;
    const name = cleanText(message.name, MAX_NAME_CHARS) || `Invitado ${who.id.slice(0, 4)}`;
    const color = who.color || this.nextColor();
    ws.serializeAttachment({ ...who, name, color });
    this.send(ws, {
      type: 'welcome',
      you: { id: who.id, name, color },
      state: this.snapshot(),
      chat: this.chat,
      viewers: this.viewers(),
      now: this.now(),
    });
    // Reconnections (`resume`) update the list without announcing the person again.
    const event = first && !message.resume ? { kind: 'join', name, color } : null;
    const viewers = this.viewers();
    this.broadcast({ type: 'presence', viewers, event }, ws);
    return this.notifyPresence(viewers.length);
  }

  /** Tells the bot how many people are in the room, only when the number changes. */
  async notifyPresence(count, expired = false) {
    const target = this.meta?.notify;
    if (!target || !this.env.NOTIFY_URL || !this.env.ORIGIN_SECRET) return;
    if (!expired && count === this.notified) return;
    this.notified = count;
    // Increasing number (survives hibernation): the bot drops updates that arrive out of order.
    this.seq = Math.max(this.now(), this.seq + 1);
    try {
      await this.fetchImpl(this.env.NOTIFY_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.env.ORIGIN_SECRET}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: this.meta.id, ...target, viewers: count, expired, seq: this.seq }),
        signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
      });
    } catch {
      // Bot offline or slow: the label catches up with the next change.
    }
  }

  async control(ws, who, message) {
    const { action } = message;
    if (!['play', 'pause', 'seek'].includes(action) || !this.allow(ws, 'control')) return;
    const now = this.now();
    const duration = this.meta.duration || 86400;
    let position = Number(message.position);
    if (!Number.isFinite(position)) position = this.position(now);
    position = Math.min(Math.max(position, 0), duration);
    if (action === 'play' && this.meta.duration && position >= this.meta.duration - 0.25) position = 0;
    const playing = action === 'play' ? true : action === 'pause' ? false : this.playback.playing;
    this.playback = { playing, position, at: now, by: who.name };
    await this.ctx.storage.put('playback', this.playback);
    this.broadcast({ type: 'state', action, state: this.snapshot(), by: { id: who.id, name: who.name, color: who.color } });
  }

  async say(ws, who, message) {
    const text = cleanText(message.text, MAX_CHAT_CHARS);
    if (!text) return;
    if (!this.allow(ws, 'chat')) {
      this.send(ws, { type: 'notice', text: 'Vas muy rápido. Espera un momento.' });
      return;
    }
    const entry = { id: randomId(9), uid: who.id, name: who.name, color: who.color, text, at: this.now() };
    this.chat.push(entry);
    if (this.chat.length > CHAT_HISTORY) this.chat.splice(0, this.chat.length - CHAT_HISTORY);
    await this.ctx.storage.put('chat', this.chat);
    this.broadcast({ type: 'chat', message: entry });
  }

  react(ws, who, message) {
    if (!REACTIONS.includes(message.emoji) || !this.allow(ws, 'react')) return;
    this.broadcast({ type: 'react', emoji: message.emoji, name: who.name, color: who.color }, ws);
  }

  async leave(ws) {
    await this.ready;
    this.gone.add(ws);
    const remaining = this.viewers();
    if (!remaining.length && this.playback.playing) {
      // Nobody left watching: stop the clock where it was.
      this.playback = { playing: false, position: this.position(), at: this.now(), by: null };
      await this.ctx.storage.put('playback', this.playback);
    }
    this.broadcast({ type: 'presence', viewers: remaining, event: null }, ws);
    await this.notifyPresence(remaining.length);
  }

  async webSocketClose(ws, code) {
    await this.leave(ws);
    try {
      ws.close(code >= 3000 && code < 5000 ? code : 1000, 'bye');
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws) {
    await this.leave(ws);
  }

  async alarm() {
    await this.ready;
    await this.notifyPresence(0, true);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4404, 'expired');
      } catch {
        // Already closed.
      }
    }
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.chat = [];
  }
}
