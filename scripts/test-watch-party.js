const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { attachmentExpiry, createWatchParty, offerWatchParty } = require('../src/services/watchParty');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'worker', 'watch-page.html'), 'utf8');
const SECRET = 'x'.repeat(40);
const ORIGIN = 'https://watch.example.workers.dev';
const VIDEO = 'https://pub-r2.example.com/videos/abc.mp4';

let mod;
async function worker() {
  mod ??= await import('../worker/watch-room.mjs');
  return mod;
}

function fakeCtx() {
  const data = new Map();
  const sockets = [];
  const ctx = {
    data,
    sockets,
    alarm: null,
    storage: {
      async get(key) { return structuredClone(data.get(key)); },
      async put(key, value) {
        if (typeof key === 'object') for (const [k, v] of Object.entries(key)) data.set(k, structuredClone(v));
        else data.set(key, structuredClone(value));
      },
      async deleteAll() { data.clear(); },
      async setAlarm(at) { ctx.alarm = at; },
    },
    blockConcurrencyWhile: (fn) => fn(),
    acceptWebSocket(ws) { sockets.push(ws); },
    getWebSockets() { return sockets.filter((ws) => !ws.closed); },
  };
  return ctx;
}

function fakeSocket() {
  return {
    sent: [],
    closed: false,
    attachment: null,
    send(data) { this.sent.push(JSON.parse(data)); },
    close(code) { this.closed = true; this.code = code; },
    serializeAttachment(value) { this.attachment = structuredClone(value); },
    deserializeAttachment() { return structuredClone(this.attachment); },
    last(type) { return [...this.sent].reverse().find((m) => m.type === type); },
    all(type) { return this.sent.filter((m) => m.type === type); },
  };
}

/** A Worker env whose ROOMS namespace runs real WatchRoom instances in memory. */
async function setup({ notifyUrl, notifyFetch, publicUrl } = {}) {
  const { WatchRoom, handleRequest } = await worker();
  const clock = { now: 1_800_000_000_000 };
  const now = () => clock.now;
  const rooms = new Map();
  const env = {
    ORIGIN_SECRET: SECRET,
    NOTIFY_URL: notifyUrl,
    PUBLIC_URL: publicUrl,
    ROOMS: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: (input, init) => {
          if (!rooms.has(id)) {
            const ctx = fakeCtx();
            rooms.set(id, { ctx, room: new WatchRoom(ctx, env, now, notifyFetch) });
          }
          return rooms.get(id).room.fetch(input instanceof Request ? input : new Request(input, init));
        },
      }),
    },
  };
  const call = (pathname, init = {}) => handleRequest(new Request(ORIGIN + pathname, init), env, PAGE, now);
  async function create(body = {}) {
    const res = await call('/rooms', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoUrl: VIDEO, title: 'Big Buck Bunny', provider: 'YouTube', requester: 'Ana', duration: 600, ...body }),
    });
    const json = await res.json();
    return { res, json, ...(json.id ? rooms.get(json.id) : {}) };
  }
  async function join(room, name) {
    const ws = fakeSocket();
    room.accept(ws);
    await room.webSocketMessage(ws, JSON.stringify({ type: 'join', name }));
    return ws;
  }
  return { clock, call, create, join, rooms };
}

test('creating a room needs the secret and an https video', async () => {
  const { call, create, clock } = await setup();
  assert.equal((await call('/rooms', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await call('/rooms', {
    method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}',
  })).status, 401);
  assert.equal((await create({ videoUrl: 'http://insecure/x.mp4' })).res.status, 400);

  const { res, json, ctx } = await create();
  assert.equal(res.status, 201);
  assert.match(json.id, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(json.url, `${ORIGIN}/w/${json.id}`);
  assert.equal(ctx.alarm, clock.now + 24 * 3600 * 1000);
  assert.equal(ctx.data.get('meta').title, 'Big Buck Bunny');

  // A Discord attachment that expires sooner closes the room with it.
  const soon = clock.now + 3600 * 1000;
  assert.equal((await create({ expiresAt: soon })).json.expiresAt, soon);
});

test('rooms created on workers.dev link to the public domain', async () => {
  const { create } = await setup({ publicUrl: 'https://ver.example.es' });
  const { json } = await create();
  assert.equal(json.url, `https://ver.example.es/w/${json.id}`);
  // A malformed PUBLIC_URL falls back to the address that was called.
  const other = await (await setup({ publicUrl: 'javascript:alert(1)' })).create();
  assert.equal(other.json.url, `${ORIGIN}/w/${other.json.id}`);
});

test('the page embeds the room safely behind a nonce CSP', async () => {
  const { call, create } = await setup();
  const { json } = await create({ title: '</script><img src=x onerror=alert(1)> $& ok' });
  const res = await call(`/w/${json.id}`);
  assert.equal(res.status, 200);
  const csp = res.headers.get('Content-Security-Policy');
  const nonce = csp.match(/'nonce-([^']+)'/)[1];
  const html = await res.text();
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.ok(!html.includes('__NONCE__') && !html.includes('__ROOM__'));
  assert.ok(!html.includes('</script><img'));
  const embedded = JSON.parse(html.match(/<script id="room" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(embedded.title, '</script><img src=x onerror=alert(1)> $& ok');
  assert.match(csp, /connect-src 'self' wss:\/\/watch\.example\.workers\.dev https:\/\/cdn\.jsdelivr\.net/);
  // Scripts only from the nonce or the pinned CDN: never inline, never eval.
  const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src '));
  assert.equal(scriptSrc, `script-src 'nonce-${nonce}' https://cdn.jsdelivr.net`);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');

  const missing = await call('/w/AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /<script id="room" type="application\/json">null<\/script>/);
  assert.equal((await call('/w/../etc')).status, 404);
  assert.equal((await call(`/w/${json.id}/ws`)).status, 426);
  assert.equal((await call(`/w/${json.id}/ws`, {
    headers: { Upgrade: 'websocket', Origin: 'https://evil.example' },
  })).status, 403);
});

test('the page script parses', () => {
  const script = PAGE.match(/<script nonce="__NONCE__">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
});

test('the page pins every external library with a version (and SRI for stylesheets)', () => {
  const external = [...PAGE.matchAll(/(?:https:\/\/cdn\.jsdelivr\.net\/npm\/|CDN \+ ')([^'"\s)]+)/g)].map((m) => m[1]);
  assert.ok(external.length >= 9);
  for (const url of external) assert.match(url, /@\d+\.\d+\.\d+\//, url);
  for (const link of PAGE.match(/<link rel="stylesheet"[^>]*>/g)) {
    assert.match(link, /integrity="sha384-[A-Za-z0-9+/=]{64}"/);
    assert.match(link, /crossorigin="anonymous"/);
  }
});

test('joining sends the state, the chat and the viewers, and announces the newcomer', async () => {
  const { create, join } = await setup();
  const { room } = await create();
  const ana = await join(room, 'Ana');
  const welcome = ana.last('welcome');
  assert.deepEqual(welcome.state, { playing: false, position: 0, at: welcome.now, by: null });
  assert.deepEqual(welcome.viewers.map((v) => v.name), ['Ana']);

  const luis = await join(room, '  Luis\u0000\u202e  ');
  assert.equal(luis.last('welcome').you.name, 'Luis');
  const presence = ana.last('presence');
  assert.deepEqual(presence.viewers.map((v) => v.name), ['Ana', 'Luis']);
  assert.deepEqual(presence.event, { kind: 'join', name: 'Luis', color: presence.viewers[1].color });
  assert.notEqual(presence.viewers[0].color, presence.viewers[1].color);

  // A reconnection updates the list without announcing again.
  const again = fakeSocket();
  room.accept(again);
  await room.webSocketMessage(again, JSON.stringify({ type: 'join', name: 'Luis', resume: true }));
  assert.equal(ana.last('presence').event, null);
});

test('play, pause and seek reach everyone with a shared clock', async () => {
  const { create, join, clock } = await setup();
  const { room } = await create();
  const ana = await join(room, 'Ana');
  const luis = await join(room, 'Luis');

  await room.webSocketMessage(ana, JSON.stringify({ type: 'control', action: 'play', position: 12 }));
  let update = luis.last('state');
  assert.equal(update.action, 'play');
  assert.equal(update.by.name, 'Ana');
  assert.deepEqual([update.state.playing, update.state.position], [true, 12]);
  assert.ok(ana.last('state'), 'the sender gets the confirmed state too');

  clock.now += 10_000;
  assert.equal(room.snapshot().position, 22);

  await room.webSocketMessage(luis, JSON.stringify({ type: 'control', action: 'pause', position: 21.8 }));
  update = ana.last('state');
  assert.deepEqual([update.state.playing, update.state.position, update.by.name], [false, 21.8, 'Luis']);
  clock.now += 60_000;
  assert.equal(room.snapshot().position, 21.8);

  // Long video: jump to 9:30 and keep the current play state.
  await room.webSocketMessage(ana, JSON.stringify({ type: 'control', action: 'play' }));
  await room.webSocketMessage(ana, JSON.stringify({ type: 'control', action: 'seek', position: 570 }));
  update = luis.last('state');
  assert.deepEqual([update.state.playing, update.state.position], [true, 570]);

  // It stops at the end, and play from the end starts over.
  clock.now += 45_000;
  assert.deepEqual([room.snapshot().playing, room.snapshot().position], [false, 600]);
  await room.webSocketMessage(ana, JSON.stringify({ type: 'control', action: 'play', position: 600 }));
  assert.equal(luis.last('state').state.position, 0);

  // Out-of-range positions are clamped; unknown actions are ignored.
  await room.webSocketMessage(ana, JSON.stringify({ type: 'control', action: 'seek', position: 99999 }));
  assert.equal(luis.last('state').state.position, 600);
  const before = luis.sent.length;
  await room.webSocketMessage(ana, JSON.stringify({ type: 'control', action: 'explode' }));
  assert.equal(luis.sent.length, before);
});

test('chat is plain text, capped, kept for newcomers and rate-limited', async () => {
  const { create, join } = await setup();
  const { room, ctx } = await create();
  const stranger = fakeSocket();
  room.accept(stranger);
  await room.webSocketMessage(stranger, JSON.stringify({ type: 'chat', text: 'sin unirse' }));
  assert.equal(room.chat.length, 0);

  const ana = await join(room, 'Ana');
  await room.webSocketMessage(ana, JSON.stringify({ type: 'chat', text: `  hola\n\n${'a'.repeat(400)}  ` }));
  const message = ana.last('chat').message;
  assert.equal(Array.from(message.text).length, 300);
  assert.match(message.text, /^hola a+$/);
  assert.equal(message.name, 'Ana');
  assert.equal(ctx.data.get('chat').length, 1);

  for (let i = 0; i < 10; i += 1) await room.webSocketMessage(ana, JSON.stringify({ type: 'chat', text: `m${i}` }));
  assert.ok(ana.last('notice'), 'too fast');
  assert.ok(room.chat.length < 11);

  const luis = await join(room, 'Luis');
  assert.equal(luis.last('welcome').chat.length, room.chat.length);
  assert.equal((await room.webSocketMessage(ana, 'x'.repeat(5000))), undefined);
});

test('chat history keeps the latest messages only', async () => {
  const { create, join, clock } = await setup();
  const { CHAT_HISTORY } = await worker();
  const { room } = await create();
  const ana = await join(room, 'Ana');
  for (let i = 0; i < CHAT_HISTORY + 15; i += 1) {
    clock.now += 2000;
    await room.webSocketMessage(ana, JSON.stringify({ type: 'chat', text: `m${i}` }));
  }
  assert.equal(room.chat.length, CHAT_HISTORY);
  assert.equal(room.chat.at(-1).text, `m${CHAT_HISTORY + 14}`);
});

test('reactions are limited to the bar and not echoed to the sender', async () => {
  const { create, join } = await setup();
  const { room } = await create();
  const ana = await join(room, 'Ana');
  const luis = await join(room, 'Luis');
  await room.webSocketMessage(ana, JSON.stringify({ type: 'react', emoji: '🔥' }));
  await room.webSocketMessage(ana, JSON.stringify({ type: 'react', emoji: '<b>' }));
  assert.deepEqual(luis.all('react').map((r) => [r.emoji, r.name]), [['🔥', 'Ana']]);
  assert.equal(ana.all('react').length, 0);
});

test('the clock stops when the last viewer leaves', async () => {
  const { create, join, clock } = await setup();
  const { room } = await create();
  const ana = await join(room, 'Ana');
  const luis = await join(room, 'Luis');
  await room.webSocketMessage(ana, JSON.stringify({ type: 'control', action: 'play', position: 100 }));
  clock.now += 5000;
  luis.closed = true;
  await room.webSocketClose(luis, 1006);
  assert.deepEqual(ana.last('presence').viewers.map((v) => v.name), ['Ana']);
  assert.equal(room.playback.playing, true);

  clock.now += 5000;
  ana.closed = true;
  await room.webSocketClose(ana, 1001);
  assert.deepEqual([room.playback.playing, room.playback.position], [false, 110]);
});

test('the room expires: sockets close and the page reports it gone', async () => {
  const { create, join, call } = await setup();
  const { room, json } = await create();
  const ana = await join(room, 'Ana');
  await room.alarm();
  assert.equal(ana.code, 4404);
  assert.equal((await call(`/w/${json.id}`)).status, 404);
});

test('attachment URLs give their expiry', () => {
  assert.equal(attachmentExpiry('https://cdn.discordapp.com/attachments/1/2/v.mp4?ex=6790a1b2&is=1&hm=2'), 0x6790a1b2 * 1000);
  assert.equal(attachmentExpiry('https://pub.example/v.mp4'), undefined);
  assert.equal(attachmentExpiry('nope'), undefined);
});

function fakeMessage(url) {
  return {
    edits: [],
    attachments: { first: () => (url ? { url } : undefined) },
    async edit(payload) { this.edits.push(JSON.parse(JSON.stringify(payload))); return this; },
  };
}
const VIDEO_RESULT = {
  mediaType: 'video', delivery: 'attachment', title: 'Gol', providerLabel: 'X (Twitter)', durationSeconds: 42,
};

test('the bot opens a room and adds the «Ver juntos» link button', async () => {
  const calls = [];
  const party = createWatchParty({
    url: ORIGIN, secret: SECRET,
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return { ok: true, status: 201, json: async () => ({ url: `${ORIGIN}/w/abc` }) };
    },
  });
  const attachment = 'https://cdn.discordapp.com/attachments/1/2/x.mp4?ex=6790a1b2&is=1&hm=2';
  const message = fakeMessage(attachment);
  const ok = await offerWatchParty(message, {
    result: VIDEO_RESULT, requesterName: 'Ana', avatarUrl: 'https://cdn.discordapp.com/a.png',
    sourceUrl: 'https://x.com/a/status/1', spoiler: true,
  }, party);
  assert.equal(ok, true);
  assert.equal(calls[0].url, `${ORIGIN}/rooms`);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(calls[0].body, {
    videoUrl: attachment, title: 'Gol', provider: 'X (Twitter)', requester: 'Ana',
    avatar: 'https://cdn.discordapp.com/a.png', sourceUrl: 'https://x.com/a/status/1',
    duration: 42, spoiler: true, expiresAt: 0x6790a1b2 * 1000,
  });
  const button = message.edits[0].components[0].components[0];
  assert.deepEqual([button.style, button.url, button.label, button.emoji.name], [5, `${ORIGIN}/w/abc`, 'Ver juntos', '🍿']);

  // Long videos go by R2: the room plays the public R2 file.
  const r2 = fakeMessage(null);
  await offerWatchParty(r2, { result: { ...VIDEO_RESULT, delivery: 'r2', publicUrl: VIDEO } }, party);
  assert.equal(calls[1].body.videoUrl, VIDEO);
  assert.equal(calls[1].body.expiresAt, undefined);
});

test('photos, a disabled service or any failure leave the post without a button', async () => {
  const ok = { ok: true, status: 201, json: async () => ({ url: `${ORIGIN}/w/abc` }) };
  const enabled = createWatchParty({ url: ORIGIN, secret: SECRET, fetchImpl: async () => ok });
  const message = fakeMessage('https://cdn.discordapp.com/x.jpg');
  assert.equal(await offerWatchParty(message, { result: { ...VIDEO_RESULT, mediaType: 'image' } }, enabled), false);
  assert.equal(await offerWatchParty(message, { result: VIDEO_RESULT }, createWatchParty({})), false);
  for (const fetchImpl of [
    async () => ({ ok: false, status: 500, json: async () => ({}) }),
    async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); },
    async () => ({ ok: true, status: 201, json: async () => ({ url: 'javascript:alert(1)' }) }),
  ]) {
    assert.equal(await offerWatchParty(message, { result: VIDEO_RESULT }, createWatchParty({ url: ORIGIN, secret: SECRET, fetchImpl })), false);
  }
  assert.equal(message.edits.length, 0);
  const broken = { ...fakeMessage('https://cdn.discordapp.com/x.mp4'), edit: async () => { throw Object.assign(new Error('x'), { code: 50013 }); } };
  assert.equal(await offerWatchParty(broken, { result: VIDEO_RESULT }, enabled), false);
});

const CHANNEL = '123456789012345678';
const MESSAGE = '223456789012345678';

test('the room tells the bot how many people are watching, only when it changes', async () => {
  const sent = [];
  const notifyFetch = async (url, init) => { sent.push({ url, init, body: JSON.parse(init.body) }); return { ok: true }; };
  const { create, join, call } = await setup({ notifyUrl: 'https://bot.example/watch/presence', notifyFetch });
  const { room, json } = await create({ notify: { channelId: CHANNEL, messageId: MESSAGE } });
  const ana = await join(room, 'Ana');
  const luis = await join(room, 'Luis');
  assert.deepEqual(sent.map((s) => s.body.viewers), [1, 2]);
  const { seq, ...first } = sent[0].body;
  assert.deepEqual(first, { room: json.id, channelId: CHANNEL, messageId: MESSAGE, viewers: 1, expired: false });
  assert.ok(sent[1].body.seq > seq, 'each update carries a newer sequence number');
  assert.equal(sent[0].url, 'https://bot.example/watch/presence');
  assert.equal(sent[0].init.headers.Authorization, `Bearer ${SECRET}`);

  // Renaming on reconnect does not change the number: no call.
  await room.webSocketMessage(luis, JSON.stringify({ type: 'join', name: 'Luis', resume: true }));
  assert.equal(sent.length, 2);

  luis.closed = true;
  await room.webSocketClose(luis, 1001);
  ana.closed = true;
  await room.webSocketClose(ana, 1001);
  assert.deepEqual(sent.map((s) => s.body.viewers), [1, 2, 1, 0]);

  await room.alarm();
  const { seq: _last, ...expired } = sent.at(-1).body;
  assert.deepEqual(expired, { room: json.id, channelId: CHANNEL, messageId: MESSAGE, viewers: 0, expired: true });

  // The page never sees where the button lives.
  const { json: other } = await create({ notify: { channelId: CHANNEL, messageId: MESSAGE } });
  const html = await (await call(`/w/${other.id}`)).text();
  assert.ok(!html.includes(MESSAGE) && !html.includes('notify'));
});

test('two people leaving at the same time bring the count to 0', async () => {
  const sent = [];
  let hold = null;
  // While `hold` is set the bot answers slowly, so the first close handler is still waiting
  // when the second runs, and the platform still lists both closing sockets.
  const notifyFetch = async (url, init) => { sent.push(JSON.parse(init.body)); if (hold) await hold; return { ok: true }; };
  const { create, join } = await setup({ notifyUrl: 'https://bot.example/watch/presence', notifyFetch });
  const { room } = await create({ notify: { channelId: CHANNEL, messageId: MESSAGE } });
  const ana = await join(room, 'Ana');
  const luis = await join(room, 'Luis');
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  const first = room.webSocketClose(ana, 1001);
  await sleep(5);
  const second = room.webSocketClose(luis, 1001);
  await sleep(5);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(sent.map((s) => s.viewers), [1, 2, 1, 0]);
  assert.ok(sent.every((s, i) => !i || s.seq > sent[i - 1].seq));
});

test('the bot ignores a presence update older than one it already has', async () => {
  const { createPresenceUpdater } = require('../src/services/watchParty');
  const client = fakeClient();
  const presence = createPresenceUpdater({ client, baseUrl: ORIGIN, delayMs: 20 });
  presence.handle(update(0, { seq: 200 }));
  presence.handle(update(1, { seq: 100 })); // sent earlier, arrived late
  await sleep(60);
  assert.equal(client.edits.length, 1);
  assert.equal(label(client.edits[0]), 'Ver juntos', 'the newest update wins');
  presence.handle(update(2, { seq: 300 }));
  await sleep(60);
  assert.equal(label(client.edits[1]), 'Ver juntos · 2 viendo');
  // A new room for the same message starts its own sequence.
  presence.handle(update(1, { room: 'AAAAAAAAAAAAAAAAAAAAAA', seq: 5 }));
  await sleep(60);
  assert.equal(label(client.edits[2]), 'Ver juntos · 1 viendo');
});

test('no notifications without NOTIFY_URL, a target, or with a broken bot', async () => {
  const sent = [];
  const notifyFetch = async (url, init) => { sent.push(init); return { ok: true }; };
  const quiet = await setup({ notifyFetch });
  const a = await quiet.create({ notify: { channelId: CHANNEL, messageId: MESSAGE } });
  await quiet.join(a.room, 'Ana');
  const noTarget = await setup({ notifyUrl: 'https://bot.example/watch/presence', notifyFetch });
  const b = await noTarget.create({ notify: { channelId: 'x', messageId: MESSAGE } });
  assert.equal(b.ctx.data.get('meta').notify, null);
  await noTarget.join(b.room, 'Ana');
  assert.equal(sent.length, 0);

  const failing = await setup({
    notifyUrl: 'https://bot.example/watch/presence',
    notifyFetch: async () => { throw new Error('offline'); },
  });
  const c = await failing.create({ notify: { channelId: CHANNEL, messageId: MESSAGE } });
  const ana = await failing.join(c.room, 'Ana');
  assert.ok(ana.last('welcome'), 'joining still works');
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function fakeClient({ guildId = '1', failWith } = {}) {
  const edits = [];
  const channel = {
    guildId,
    messages: {
      async edit(id, payload) {
        if (failWith) throw failWith;
        edits.push({ id, payload: JSON.parse(JSON.stringify(payload)) });
      },
    },
  };
  return { edits, channels: { fetch: async () => channel } };
}
const ROOM = 'zP7BOthXSmy-ygksV56u_w';
const update = (viewers, extra = {}) => ({ room: ROOM, channelId: CHANNEL, messageId: MESSAGE, viewers, expired: false, ...extra });
const label = (edit) => edit.payload.components[0]?.components[0]?.label;

test('the bot groups presence updates and shows the number next to «Ver juntos»', async () => {
  const { createPresenceUpdater } = require('../src/services/watchParty');
  const client = fakeClient();
  const presence = createPresenceUpdater({ client, baseUrl: ORIGIN, delayMs: 20 });
  presence.handle(update(1));
  presence.handle(update(2));
  presence.handle(update(3));
  await sleep(60);
  assert.equal(client.edits.length, 1);
  assert.equal(label(client.edits[0]), 'Ver juntos · 3 viendo');
  assert.equal(client.edits[0].payload.components[0].components[0].url, `${ORIGIN}/w/${ROOM}`);
  assert.equal(client.edits[0].id, MESSAGE);

  presence.handle(update(3));
  await sleep(60);
  assert.equal(client.edits.length, 1, 'same number: no edit');

  presence.handle(update(0));
  await sleep(60);
  assert.equal(label(client.edits[1]), 'Ver juntos');

  presence.handle(update(0, { expired: true }));
  await sleep(60);
  assert.deepEqual(client.edits[2].payload.components, []);
});

test('malformed, foreign-guild or failing presence updates change nothing', async () => {
  const { createPresenceUpdater } = require('../src/services/watchParty');
  const client = fakeClient();
  const presence = createPresenceUpdater({ client, baseUrl: ORIGIN, delayMs: 10, isAllowedGuild: () => false });
  assert.equal(presence.handle(update(1, { room: '../x' })), false);
  assert.equal(presence.handle(update(-1)), false);
  assert.equal(presence.handle(update(1, { messageId: 'abc' })), false);
  assert.equal(presence.handle(update(1)), true);
  await sleep(40);
  assert.equal(client.edits.length, 0);

  const broken = createPresenceUpdater({
    client: fakeClient({ failWith: Object.assign(new Error('x'), { code: 10008 }) }), baseUrl: ORIGIN, delayMs: 10,
  });
  broken.handle(update(2));
  await sleep(40);
});

test('the bot only accepts presence updates with the watch secret', async () => {
  const crypto = require('node:crypto');
  const { createInteractionsServer } = require('../src/services/interactionsServer');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const received = [];
  const server = createInteractionsServer({
    client: { on() {}, off() {} }, publicKey: hex, secret: 'i'.repeat(40), port: 0,
    watchSecret: SECRET, onWatchPresence: (u) => received.push(u),
  });
  const port = await server.listen();
  const post = (auth) => fetch(`http://127.0.0.1:${port}/watch/presence`, {
    method: 'POST', headers: auth ? { Authorization: auth } : {}, body: JSON.stringify(update(2)),
  });
  try {
    assert.equal((await post()).status, 401);
    assert.equal((await post('Bearer nope')).status, 401);
    assert.equal((await post(`Bearer ${'i'.repeat(40)}`)).status, 401, 'the interactions secret is not enough');
    assert.equal((await post(`Bearer ${SECRET}`)).status, 202);
    assert.deepEqual(received, [update(2)]);
  } finally {
    await server.close();
  }
});

test('the room is created with the message that holds the button', async () => {
  const calls = [];
  const party = createWatchParty({
    url: ORIGIN, secret: SECRET,
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, status: 201, json: async () => ({ url: `${ORIGIN}/w/abc` }) };
    },
  });
  const message = { ...fakeMessage('https://cdn.discordapp.com/x.mp4'), id: MESSAGE, channelId: CHANNEL };
  assert.equal(await offerWatchParty(message, { result: VIDEO_RESULT }, party), true);
  assert.deepEqual(calls[0].notify, { channelId: CHANNEL, messageId: MESSAGE });
  assert.equal(message.edits[0].components[0].components[0].label, 'Ver juntos');
});
