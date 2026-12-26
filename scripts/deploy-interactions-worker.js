/**
 * Publish worker/interactions.mjs to Cloudflare (Workers API, no wrangler needed).
 *
 *   node scripts/deploy-interactions-worker.js
 *
 * Reads .env: CF_API_TOKEN, CF_ACCOUNT_ID, CF_KV_NAMESPACE_ID, INTERACTIONS_ORIGIN_URL,
 * INTERACTIONS_SECRET and DISCORD_PUBLIC_KEY. Without DISCORD_PUBLIC_KEY it asks Discord for
 * the app's verify_key with DISCORD_BOT_TOKEN.
 * Or CF_CREDENTIALS_FILE=<json with token and accountId> in place of CF_API_TOKEN/CF_ACCOUNT_ID.
 * The token needs Workers Scripts:Edit. Secrets are sent to Cloudflare and never printed.
 */
require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');

const WORKER_NAME = process.env.WORKER_NAME || 'dc-downloader-interactions';
const COMPATIBILITY_DATE = '2026-12-01';

function credentials() {
  if (process.env.CF_CREDENTIALS_FILE) {
    const file = JSON.parse(fs.readFileSync(process.env.CF_CREDENTIALS_FILE, 'utf8'));
    return { token: file.token, accountId: file.accountId };
  }
  return { token: process.env.CF_API_TOKEN, accountId: process.env.CF_ACCOUNT_ID };
}

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`Falta ${name}`);
  return value;
}

async function discordPublicKey() {
  const botToken = required('DISCORD_BOT_TOKEN');
  const res = await fetch('https://discord.com/api/v10/applications/@me', {
    headers: { Authorization: `Bot ${botToken}` },
  });
  const app = await res.json();
  if (!res.ok || !app.verify_key) throw new Error(`Discord no devolvió la clave pública (${res.status})`);
  return app.verify_key;
}

async function main() {
  const { token, accountId } = credentials();
  if (!token || !accountId) throw new Error('Faltan credenciales de Cloudflare');
  const kvId = required('CF_KV_NAMESPACE_ID');
  const originUrl = required('INTERACTIONS_ORIGIN_URL').replace(/\/+$/, '');
  const secret = required('INTERACTIONS_SECRET');
  const publicKey = String(process.env.DISCORD_PUBLIC_KEY || '').trim() || await discordPublicKey();
  if (secret.length < 32) throw new Error('INTERACTIONS_SECRET debe tener al menos 32 caracteres');

  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${WORKER_NAME}`;
  const auth = { Authorization: `Bearer ${token}` };
  const source = fs.readFileSync(path.join(__dirname, '..', 'worker', 'interactions.mjs'), 'utf8');
  const metadata = {
    main_module: 'interactions.mjs',
    compatibility_date: COMPATIBILITY_DATE,
    bindings: [
      { type: 'kv_namespace', name: 'PENDING', namespace_id: kvId },
      { type: 'plain_text', name: 'ORIGIN_URL', text: originUrl },
      { type: 'plain_text', name: 'DISCORD_PUBLIC_KEY', text: publicKey },
      { type: 'secret_text', name: 'ORIGIN_SECRET', text: secret },
    ],
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('interactions.mjs', new Blob([source], { type: 'application/javascript+module' }), 'interactions.mjs');

  const upload = await fetch(base, { method: 'PUT', headers: auth, body: form });
  const uploaded = await upload.json();
  if (!uploaded.success) throw new Error(`Subida rechazada: ${JSON.stringify(uploaded.errors)}`);

  const subdomain = await fetch(`${base}/subdomain`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, previews_enabled: false }),
  });
  const enabled = await subdomain.json();
  if (!enabled.success) throw new Error(`No se pudo activar workers.dev: ${JSON.stringify(enabled.errors)}`);
  console.log(`Worker ${WORKER_NAME} publicado (etag ${uploaded.result?.etag || '-'})`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
