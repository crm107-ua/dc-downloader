/**
 * Interactions through the Cloudflare Worker: signature checks, forwarding to the bot, the
 * offline queue, the local receiver, replaying saved requests and the tunnel child process.
 *
 *   node --test scripts/test-interactions.js
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { Client, MessageFlags, ChatInputCommandInteraction } = require('discord.js');

const { createInteractionsServer } = require('../src/services/interactionsServer');
const {
  createPendingInteractions, createSeenStore, makeReplayable,
} = require('../src/services/pendingInteractions');
const { startTunnel } = require('../src/services/tunnel');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUBLIC_HEX = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
const SECRET = 's'.repeat(40);

function signed(body, { timestamp = String(Math.floor(Date.now() / 1000)), key = privateKey } = {}) {
  return {
    'x-signature-ed25519': crypto.sign(null, Buffer.from(timestamp + body), key).toString('hex'),
    'x-signature-timestamp': timestamp,
  };
}

function command(name, { id = '1100000000000000001', user = '200', guild = '300' } = {}) {
  return {
    id, type: 2, token: 'tok', application_id: '9', guild_id: guild, channel_id: '400', version: 1,
    locale: 'es-ES', app_permissions: '0', entitlements: [], authorizing_integration_owners: { 0: guild },
    attachment_size_limit: 10485760, context: 0,
    member: { user: { id: user, username: `u${user}` } },
    data: { name, type: 1, options: [{ name: 'url', type: 3, value: 'https://x.com/a/status/1' }] },
  };
}

class MemoryKV {
  constructor() { this.items = new Map(); }
  async put(name, value, { metadata } = {}) { this.items.set(name, { value, metadata }); }
  async get(name, type) {
    const item = this.items.get(name);
    if (!item) return null;
    return type === 'json' ? JSON.parse(item.value) : item.value;
  }
  async delete(name) { this.items.delete(name); }
  async list({ prefix = '' } = {}) {
    const keys = [...this.items].filter(([name]) => name.startsWith(prefix))
      .map(([name, { metadata }]) => ({ name, metadata }));
    return { keys, list_complete: true };
  }
}

async function loadWorker() {
  return import(pathToFileURL(path.join(__dirname, '..', 'worker', 'interactions.mjs')).href);
}

function workerHarness(originHandler) {
  const env = {
    PENDING: new MemoryKV(), ORIGIN_URL: 'https://origin.test', ORIGIN_SECRET: SECRET, DISCORD_PUBLIC_KEY: PUBLIC_HEX,
  };
  const calls = [];
  const background = [];
  const ctx = { waitUntil: (promise) => background.push(promise) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return originHandler(String(url), init);
  };
  const restore = () => { globalThis.fetch = realFetch; };
  return { env, ctx, calls, background, restore };
}

async function post(worker, h, body, headers = signed(body)) {
  const request = new Request('https://worker.test/interactions', { method: 'POST', body, headers });
  return worker.fetch(request, h.env, h.ctx);
}

test('Worker rejects bad signatures and answers the PING itself', async () => {
  const { default: worker } = await loadWorker();
  const h = workerHarness(() => { throw new Error('no debe llamar al bot'); });
  try {
    const body = JSON.stringify({ type: 1 });
    assert.equal((await post(worker, h, body, { 'x-signature-ed25519': '00'.repeat(64), 'x-signature-timestamp': '1' })).status, 401);
    const other = crypto.generateKeyPairSync('ed25519').privateKey;
    assert.equal((await post(worker, h, body, signed(body, { key: other }))).status, 401);
    const pong = await post(worker, h, body);
    assert.equal(pong.status, 200);
    assert.deepEqual(await pong.json(), { type: 1 });
    assert.equal(h.calls.length, 0);
  } finally {
    h.restore();
  }
});

test('Worker forwards to the bot and returns an empty 202 once the bot answered Discord', async () => {
  const { default: worker } = await loadWorker();
  const h = workerHarness(async () => Response.json({ acked: true }));
  try {
    const body = JSON.stringify(command('video'));
    const headers = signed(body);
    const res = await post(worker, h, body, headers);
    assert.equal(res.status, 202);
    assert.equal(await res.text(), '');
    assert.equal(h.calls[0].url, 'https://origin.test/interactions');
    assert.equal(h.calls[0].init.headers['x-origin-secret'], SECRET);
    assert.equal(h.calls[0].init.headers['x-signature-ed25519'], headers['x-signature-ed25519']);
    assert.equal(h.calls[0].init.body, body);
    assert.equal(h.env.PENDING.items.size, 0);
  } finally {
    h.restore();
  }
});

test('Worker tells the user when the bot was reachable but did not answer', async () => {
  const { default: worker, MESSAGES } = await loadWorker();
  const h = workerHarness(async () => Response.json({ acked: false }));
  try {
    const res = await post(worker, h, JSON.stringify(command('video')));
    const reply = await res.json();
    assert.equal(reply.type, 4);
    assert.equal(reply.data.content, MESSAGES.notAcked);
    assert.equal(reply.data.flags, MessageFlags.Ephemeral);
  } finally {
    h.restore();
  }
});

test('Worker saves /video and /programar while the bot is off, with per-user and total limits', async () => {
  const { default: worker, MESSAGES, MAX_PENDING_PER_USER } = await loadWorker();
  const h = workerHarness(async (url) => {
    if (url.endsWith('/drain')) throw new TypeError('fetch failed');
    return new Response('tunnel down', { status: 530 });
  });
  try {
    for (let i = 0; i < MAX_PENDING_PER_USER; i += 1) {
      const name = i === 0 ? 'programar' : 'video';
      const res = await post(worker, h, JSON.stringify(command(name, { id: `11000000000000000${10 + i}` })));
      const reply = await res.json();
      assert.equal(reply.type, 4);
      assert.equal(reply.data.flags, MessageFlags.Ephemeral);
      assert.equal(reply.data.content, MESSAGES.queued(name));
    }
    const saved = [...h.env.PENDING.items];
    assert.equal(saved.length, MAX_PENDING_PER_USER);
    const [key, { value, metadata }] = saved[0];
    assert.match(key, /^p:\d+:1100000000000000010$/);
    assert.deepEqual(metadata, { user: '200', command: 'programar' });
    assert.equal(JSON.parse(value).interaction.data.name, 'programar');

    const full = await (await post(worker, h, JSON.stringify(command('video', { id: '1100000000000000099' })))).json();
    assert.equal(full.data.content, MESSAGES.userFull);
    const other = await (await post(worker, h, JSON.stringify(command('video', { id: '1100000000000000098', user: '201' })))).json();
    assert.equal(other.data.content, MESSAGES.queued('video'));
    assert.equal(h.env.PENDING.items.size, MAX_PENDING_PER_USER + 1);

    // Same interaction twice: stored once.
    await post(worker, h, JSON.stringify(command('video', { id: '1100000000000000098', user: '201' })));
    assert.equal(h.env.PENDING.items.size, MAX_PENDING_PER_USER + 1);

    await Promise.all(h.background);
    assert.ok(h.calls.some((c) => c.url === 'https://origin.test/drain' && c.init.headers['x-origin-secret'] === SECRET));
  } finally {
    h.restore();
  }
});

test('Worker only warns for other commands, components and DMs while the bot is off', async () => {
  const { default: worker, MESSAGES } = await loadWorker();
  const h = workerHarness(async () => { throw new TypeError('fetch failed'); });
  try {
    const help = await (await post(worker, h, JSON.stringify(command('help')))).json();
    assert.equal(help.data.content, MESSAGES.offline);
    const component = { ...command('video'), type: 3, data: { custom_id: 'igcarousel:1', component_type: 3 } };
    assert.equal((await (await post(worker, h, JSON.stringify(component))).json()).data.content, MESSAGES.offline);
    const dm = { ...command('video'), guild_id: undefined };
    assert.equal((await (await post(worker, h, JSON.stringify(dm))).json()).data.content, MESSAGES.offline);
    assert.equal(h.env.PENDING.items.size, 0);
  } finally {
    h.restore();
  }
});

test('Worker serves the saved requests only with the shared secret', async () => {
  const { default: worker } = await loadWorker();
  const h = workerHarness(async () => { throw new Error('no'); });
  try {
    await h.env.PENDING.put('p:5:1', JSON.stringify({ queuedAt: 5, interaction: command('video') }));
    const anonymous = await worker.fetch(new Request('https://worker.test/pending'), h.env, h.ctx);
    assert.equal(anonymous.status, 401);
    const wrong = await worker.fetch(new Request('https://worker.test/pending', { headers: { authorization: 'Bearer nope' } }), h.env, h.ctx);
    assert.equal(wrong.status, 401);
    const auth = { authorization: `Bearer ${SECRET}` };
    const list = await (await worker.fetch(new Request('https://worker.test/pending', { headers: auth }), h.env, h.ctx)).json();
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].key, 'p:5:1');
    assert.equal(list.items[0].queuedAt, 5);
    const removed = await worker.fetch(new Request('https://worker.test/pending/p%3A5%3A1', { method: 'DELETE', headers: auth }), h.env, h.ctx);
    assert.equal(removed.status, 204);
    assert.equal(h.env.PENDING.items.size, 0);
  } finally {
    h.restore();
  }
});

test('Worker test mode treats one user as offline without waking the bot, and drains when turned off', async () => {
  const { default: worker, MESSAGES } = await loadWorker();
  const h = workerHarness(async (url) => (url.endsWith('/drain') ? new Response(null, { status: 202 }) : Response.json({ acked: true })));
  const admin = (method, pathName) => worker.fetch(
    new Request(`https://worker.test${pathName}`, { method, headers: { authorization: `Bearer ${SECRET}` } }), h.env, h.ctx,
  );
  try {
    assert.equal((await worker.fetch(new Request('https://worker.test/simulate/200', { method: 'PUT' }), h.env, h.ctx)).status, 401);
    assert.deepEqual(await (await admin('PUT', '/simulate/200?minutes=999')).json(), { user: '200', minutes: 60 });
    assert.equal((await admin('PUT', '/simulate/not-a-user')).status, 404);
    assert.deepEqual((await (await admin('GET', '/simulate')).json()).users.map((u) => u.user), ['200']);

    const mine = await (await post(worker, h, JSON.stringify(command('video', { id: '1100000000000000050' })))).json();
    assert.equal(mine.data.content, MESSAGES.queued('video'));
    assert.equal(h.calls.length, 0, 'ni reenvía al bot ni le pide procesar la cola');
    assert.equal([...h.env.PENDING.items.keys()].filter((k) => k.startsWith('p:')).length, 1);

    const help = await (await post(worker, h, JSON.stringify(command('help', { id: '1100000000000000051' })))).json();
    assert.equal(help.data.content, MESSAGES.offline);

    const other = await post(worker, h, JSON.stringify(command('video', { id: '1100000000000000052', user: '201' })));
    assert.equal(other.status, 202);
    assert.equal(h.calls.at(-1).url, 'https://origin.test/interactions');

    assert.equal((await admin('DELETE', '/simulate/200')).status, 204);
    await Promise.all(h.background);
    assert.equal(h.calls.at(-1).url, 'https://origin.test/drain');
    assert.equal(h.env.PENDING.items.has('simulate:200'), false);
    const after = await post(worker, h, JSON.stringify(command('video', { id: '1100000000000000053' })));
    assert.equal(after.status, 202);
  } finally {
    h.restore();
  }
});

function fakeClient({ ackAfterMs = 10, acknowledges = (raw) => raw.data?.name !== 'ignored' } = {}) {
  const client = new EventEmitter();
  client.actions = {
    InteractionCreate: {
      handle(raw) {
        const interaction = { id: raw.id, deferred: false, replied: false };
        client.emit('interactionCreate', interaction);
        if (acknowledges(raw)) setTimeout(() => { interaction.deferred = true; }, ackAfterMs);
      },
    },
  };
  return client;
}

async function withServer(options, fn) {
  const events = { acked: [], drains: 0 };
  const server = createInteractionsServer({
    client: options.client || fakeClient(),
    publicKey: PUBLIC_HEX,
    secret: SECRET,
    port: 0,
    ackWaitMs: options.ackWaitMs ?? 500,
    isAvailable: options.isAvailable,
    onAcked: (id) => events.acked.push(id),
    onDrainRequest: () => { events.drains += 1; },
  });
  const port = await server.listen();
  try {
    await fn(`http://127.0.0.1:${port}`, events);
  } finally {
    await server.close();
  }
}

test('bot receiver checks the secret and the Discord signature before dispatching', async () => {
  await withServer({}, async (base, events) => {
    const body = JSON.stringify(command('video'));
    const send = (headers) => fetch(`${base}/interactions`, { method: 'POST', body, headers });
    assert.equal((await send({ ...signed(body) })).status, 401);
    assert.equal((await send({ ...signed(body), 'x-origin-secret': 'x'.repeat(40) })).status, 401);
    assert.equal((await send({ 'x-origin-secret': SECRET, 'x-signature-ed25519': '0'.repeat(128), 'x-signature-timestamp': '1' })).status, 401);
    const stale = String(Math.floor(Date.now() / 1000) - 3600);
    assert.equal((await send({ ...signed(body, { timestamp: stale }), 'x-origin-secret': SECRET })).status, 401);
    const ok = await send({ ...signed(body), 'x-origin-secret': SECRET });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { acked: true });
    assert.deepEqual(events.acked, ['1100000000000000001']);
    assert.equal((await fetch(`${base}/other`, { method: 'POST' })).status, 404);
  });
});

test('bot receiver reports a missing acknowledgement, refuses while shutting down and drains on request', async () => {
  let available = true;
  await withServer({ ackWaitMs: 120, isAvailable: () => available }, async (base, events) => {
    const ignored = JSON.stringify(command('ignored', { id: '1100000000000000002' }));
    const res = await fetch(`${base}/interactions`, { method: 'POST', body: ignored, headers: { ...signed(ignored), 'x-origin-secret': SECRET } });
    assert.deepEqual(await res.json(), { acked: false });
    assert.deepEqual(events.acked, []);

    const drain = await fetch(`${base}/drain`, { method: 'POST', headers: { 'x-origin-secret': SECRET } });
    assert.equal(drain.status, 202);
    assert.equal(events.drains, 1);

    available = false;
    const body = JSON.stringify(command('video'));
    const off = await fetch(`${base}/interactions`, { method: 'POST', body, headers: { ...signed(body), 'x-origin-secret': SECRET } });
    assert.equal(off.status, 503);
    await fetch(`${base}/drain`, { method: 'POST', headers: { 'x-origin-secret': SECRET } });
    assert.equal(events.drains, 1);
  });
});

function fakeTargets({ dmClosed = false } = {}) {
  const log = [];
  const message = (where, payload) => ({
    where,
    payload,
    async edit(next) { log.push(['edit', where, next]); return message(where, { ...payload, ...next }); },
    async delete() { log.push(['delete', where]); },
  });
  const user = {
    id: '200',
    async send(payload) {
      if (dmClosed) throw new Error('Cannot send messages to this user');
      log.push(['dm', payload]);
      return message('dm', payload);
    },
  };
  const channel = { async send(payload) { log.push(['channel', payload]); return message('channel', payload); } };
  return { log, user, channel };
}

test('a replayed request sends ephemeral replies by DM and public ones to the channel', async () => {
  const t = fakeTargets();
  const interaction = makeReplayable({ id: '1', user: t.user, channel: t.channel, deferred: false, replied: false }, { queuedAt: Date.UTC(2026, 11, 26, 3, 12) });
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  assert.equal(interaction.deferred, true);
  assert.equal(interaction.ephemeral, true);
  assert.equal(t.log[0][0], 'dm');
  assert.equal(t.log[0][1].content, '⏳ Procesando el `/video` que <@200> guardó con el servidor apagado (26/12, 04:12)…');
  await interaction.editReply({ content: 'Guardado', embeds: [] });
  assert.deepEqual(t.log[1], ['edit', 'dm', { content: 'Guardado', embeds: [] }]);

  const pub = makeReplayable({ id: '2', user: t.user, channel: t.channel, deferred: false, replied: false }, { queuedAt: Date.now() });
  await pub.deferReply();
  assert.equal(t.log[2][0], 'channel');
  assert.deepEqual(t.log[2][1].allowedMentions, { users: ['200'] });
  await pub.deleteReply();
  assert.deepEqual(t.log[3], ['delete', 'channel']);
  await pub.followUp({ content: 'error' });
  assert.equal(t.log[4][0], 'channel');

  const rejected = makeReplayable({ id: '3', user: t.user, channel: t.channel, deferred: false, replied: false }, { queuedAt: Date.now() });
  await rejected.reply({ content: 'URL inválida.', flags: MessageFlags.Ephemeral });
  assert.equal(rejected.replied, true);
  assert.deepEqual(t.log[5], ['dm', { allowedMentions: { users: ['200'] }, content: 'URL inválida.' }]);
});

test('a replayed request warns the user once by DM when the bot cannot post in the channel', async () => {
  const t = fakeTargets();
  const denied = Object.assign(new Error('Missing Access'), { code: 50001 });
  t.channel.send = async () => { throw denied; };
  const interaction = makeReplayable(
    { id: '1', commandName: 'video', channelId: '400', user: t.user, channel: t.channel },
    { queuedAt: Date.now() },
  );
  await assert.rejects(interaction.deferReply(), /Missing Access/);
  await assert.rejects(interaction.followUp({ content: 'Descarga OK pero falló el envío' }), /Missing Access/);
  assert.deepEqual(t.log, [['dm', {
    content: '⚠️ No pude publicar tu `/video` guardado en <#400>: el bot no tiene acceso a ese canal.',
  }]]);
});

test('a replayed ephemeral reply falls back to the channel when DMs are closed', async () => {
  const t = fakeTargets({ dmClosed: true });
  const interaction = makeReplayable({ id: '1', user: t.user, channel: t.channel }, { queuedAt: Date.now() });
  await interaction.reply({ content: 'Guardado', flags: MessageFlags.Ephemeral });
  assert.equal(t.log[0][0], 'channel');
});

test('a real discord.js interaction built from the saved payload keeps its options', async () => {
  const client = new Client({ intents: [] });
  try {
    const raw = {
      ...command('video'),
      data: {
        id: '7', name: 'video', type: 1,
        options: [{ name: 'url', type: 3, value: 'https://x.com/a/status/1' }, { name: 'spoiler', type: 5, value: true }],
      },
    };
    const pending = createPendingInteractions({
      client, workerUrl: 'https://worker.test', secret: SECRET, seen: { has: () => false, add: () => {} },
      fetchImpl: async (url, init = {}) => ((init.method || 'GET') === 'GET'
        ? Response.json({ items: [{ key: 'p:1:x', queuedAt: 1, interaction: raw }] })
        : new Response(null, { status: 204 })),
      dispatch: async (created) => { built = created; },
    });
    let built;
    await pending.drain();
    const interaction = built;
    assert.ok(interaction instanceof ChatInputCommandInteraction);
    assert.equal(interaction.isChatInputCommand(), true);
    assert.equal(interaction.commandName, 'video');
    assert.equal(interaction.options.getString('url', true), 'https://x.com/a/status/1');
    assert.equal(interaction.options.getBoolean('spoiler'), true);
    assert.equal(interaction.user.id, '200');
    assert.equal(interaction.replayed, true);
    await assert.rejects(interaction.deferReply(), /No hay canal/);
  } finally {
    await client.destroy();
  }
});

function pendingHarness(items) {
  const calls = [];
  const store = new Map(items.map((item) => [item.key, item]));
  const fetchImpl = async (url, init = {}) => {
    calls.push([init.method || 'GET', url, init.headers?.authorization]);
    if ((init.method || 'GET') === 'GET') return Response.json({ items: [...store.values()] });
    store.delete(decodeURIComponent(url.split('/pending/')[1]));
    return new Response(null, { status: 204 });
  };
  return { calls, store, fetchImpl };
}

test('draining runs each saved request once, oldest first, after removing it from the queue', async () => {
  const h = pendingHarness([
    { key: 'p:20:b', queuedAt: 20, interaction: command('programar', { id: 'b' }) },
    { key: 'p:10:a', queuedAt: 10, interaction: command('video', { id: 'a' }) },
    { key: 'p:30:c', queuedAt: 30, interaction: command('video', { id: 'c' }) },
  ]);
  const seen = new Set(['c']);
  const dispatched = [];
  const pending = createPendingInteractions({
    client: {},
    workerUrl: 'https://worker.test',
    secret: SECRET,
    seen: { has: (id) => seen.has(id), add: (id) => seen.add(id) },
    fetchImpl: h.fetchImpl,
    createInteraction: (_client, raw) => ({ id: raw.id, user: { id: '200' }, channel: null }),
    dispatch: async (interaction, context) => {
      assert.equal(h.store.has(`p:${context.queuedAt}:${interaction.id}`), false, 'se retira antes de ejecutarse');
      dispatched.push([interaction.id, interaction.replayed]);
    },
  });
  await pending.drain();
  assert.deepEqual(dispatched, [['a', true], ['b', true]]);
  assert.equal(h.store.size, 0);
  assert.ok(h.calls.every(([, , auth]) => auth === `Bearer ${SECRET}`));
  assert.ok(seen.has('a') && seen.has('b'));

  await pending.drain();
  assert.equal(dispatched.length, 2);
});

test('draining stops when the bot starts shutting down', async () => {
  const h = pendingHarness([
    { key: 'p:10:a', queuedAt: 10, interaction: command('video', { id: 'a' }) },
    { key: 'p:20:b', queuedAt: 20, interaction: command('video', { id: 'b' }) },
  ]);
  let available = true;
  const dispatched = [];
  const pending = createPendingInteractions({
    client: {},
    workerUrl: 'https://worker.test',
    secret: SECRET,
    seen: { has: () => false, add: () => {} },
    isAvailable: () => available,
    fetchImpl: h.fetchImpl,
    createInteraction: (_client, raw) => ({ id: raw.id, user: { id: '200' } }),
    dispatch: async (interaction) => { dispatched.push(interaction.id); available = false; },
  });
  await pending.drain();
  assert.deepEqual(dispatched, ['a']);
  assert.equal(h.store.has('p:20:b'), true);
});

test('answered interaction ids persist across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-seen-'));
  try {
    const file = path.join(dir, 'state', 'interactions-seen.json');
    const first = createSeenStore(file);
    first.add('1');
    first.add('2');
    assert.equal(createSeenStore(file).has('2'), true);
    fs.writeFileSync(file, '{broken');
    assert.equal(createSeenStore(file).has('1'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the tunnel child gets its token by environment, restarts after a crash and stops cleanly', async () => {
  const spawned = [];
  const spawnImpl = (bin, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = null;
    child.kill = (signal) => { child.killed = signal; setImmediate(() => child.emit('exit', null, signal)); };
    spawned.push({ bin, args, options, child });
    return child;
  };
  const tunnel = startTunnel({ token: 'tunnel-token', bin: 'cloudflared-test', spawnImpl });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, 'cloudflared-test');
  assert.deepEqual(spawned[0].args, ['tunnel', '--no-autoupdate', 'run']);
  assert.equal(spawned[0].options.env.TUNNEL_TOKEN, 'tunnel-token');
  assert.equal(spawned[0].args.join(' ').includes('tunnel-token'), false);

  spawned[0].child.emit('exit', 1, null);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(spawned.length, 2);

  tunnel.stop();
  assert.equal(spawned[1].child.killed, 'SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(spawned.length, 2);
});
