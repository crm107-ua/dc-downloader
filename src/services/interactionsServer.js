const crypto = require('node:crypto');
const http = require('node:http');
const { Events } = require('discord.js');

/**
 * Local HTTP receiver for interactions that the Cloudflare Worker forwards through the tunnel.
 * Each interaction goes into discord.js as if it came over the Gateway, so commands and
 * collectors work unchanged and answer through the REST callback. The response says whether
 * Discord got an acknowledgement in time; otherwise the Worker answers the user itself.
 */

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_BODY_BYTES = 1024 * 1024;
const ACK_WAIT_MS = 1800;
const MAX_CLOCK_SKEW_SECONDS = 300;

function publicKeyFromHex(hex) {
  if (!/^[0-9a-f]{64}$/i.test(hex || '')) throw new Error('Clave pública de Discord inválida');
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(hex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
}

function sameSecret(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function validSignature(key, signature, timestamp, body, nowMs) {
  if (!/^[0-9a-f]{128}$/i.test(signature || '') || !/^\d+$/.test(timestamp || '')) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) return false;
  try {
    return crypto.verify(null, Buffer.from(timestamp + body), key, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, value) {
  const body = value === undefined ? '' : JSON.stringify(value);
  res.writeHead(status, value === undefined ? {} : { 'content-type': 'application/json' });
  res.end(body);
}

/**
 * @param {{
 *   client: import('discord.js').Client,
 *   publicKey: string,
 *   secret: string,
 *   port: number,
 *   host?: string,
 *   isAvailable?: () => boolean,
 *   onAcked?: (interactionId: string) => void,
 *   onDrainRequest?: () => void,
 *   watchSecret?: string,
 *   onWatchPresence?: (update: object) => void,
 *   ackWaitMs?: number,
 *   now?: () => number,
 * }} options
 */
function createInteractionsServer({
  client,
  publicKey,
  secret,
  port,
  host = '127.0.0.1',
  isAvailable = () => true,
  onAcked = () => {},
  onDrainRequest = () => {},
  watchSecret = '',
  onWatchPresence = () => {},
  ackWaitMs = ACK_WAIT_MS,
  now = Date.now,
}) {
  const key = publicKeyFromHex(publicKey);
  const watchers = new Map();
  const capture = (interaction) => watchers.get(interaction.id)?.(interaction);
  client.on(Events.InteractionCreate, capture);

  async function dispatch(raw) {
    let interaction = null;
    watchers.set(raw.id, (created) => { interaction = created; });
    try {
      client.actions.InteractionCreate.handle(raw);
    } finally {
      watchers.delete(raw.id);
    }
    if (!interaction) return false;
    const deadline = now() + ackWaitMs;
    while (!(interaction.deferred || interaction.replied) && now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return Boolean(interaction.deferred || interaction.replied);
  }

  const server = http.createServer(async (req, res) => {
    try {
      // «Ver juntos» rooms report how many people are watching (worker/watch-room.mjs).
      if (req.method === 'POST' && req.url === '/watch/presence') {
        const auth = String(req.headers.authorization || '');
        if (!watchSecret || !sameSecret(auth.startsWith('Bearer ') ? auth.slice(7) : '', watchSecret)) {
          send(res, 401);
          return;
        }
        const update = JSON.parse(await readBody(req));
        send(res, 202);
        onWatchPresence(update);
        return;
      }
      if (req.method !== 'POST' || !['/interactions', '/drain'].includes(req.url)) {
        send(res, 404);
        return;
      }
      if (!sameSecret(req.headers['x-origin-secret'], secret)) {
        send(res, 401);
        return;
      }
      if (req.url === '/drain') {
        send(res, 202);
        if (isAvailable()) onDrainRequest();
        return;
      }
      const body = await readBody(req);
      const signature = req.headers['x-signature-ed25519'];
      const timestamp = req.headers['x-signature-timestamp'];
      if (!validSignature(key, signature, timestamp, body, now())) {
        send(res, 401);
        return;
      }
      // While shutting down the Worker saves the request instead.
      if (!isAvailable()) {
        send(res, 503);
        return;
      }
      const raw = JSON.parse(body);
      if (raw.type === 1) {
        send(res, 200, { type: 1 });
        return;
      }
      const acked = await dispatch(raw);
      if (acked) onAcked(raw.id);
      else console.warn(`[interactions] sin respuesta a tiempo req=${raw.id} tipo=${raw.type}`);
      send(res, 200, { acked });
    } catch (err) {
      console.error('[interactions] error:', err.message || err);
      if (!res.headersSent) send(res, 500);
    }
  });

  return {
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      });
    },
    close() {
      client.off(Events.InteractionCreate, capture);
      const closed = new Promise((resolve) => server.close(() => resolve()));
      // The tunnel keeps connections alive: drop them so close() does not wait for them.
      server.closeAllConnections();
      return closed;
    },
  };
}

module.exports = { createInteractionsServer, publicKeyFromHex };
