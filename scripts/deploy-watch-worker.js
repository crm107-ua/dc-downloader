/**
 * Publish the «Ver juntos» Worker (worker/watch.mjs + watch-room.mjs + watch-page.html) to
 * Cloudflare with the Workers API, no wrangler needed.
 *
 *   node scripts/deploy-watch-worker.js
 *
 * Reads .env: CF_API_TOKEN, CF_ACCOUNT_ID and WATCH_PARTY_SECRET (same value the bot uses).
 * Optional: WATCH_PARTY_HOSTNAME + CF_ZONE_ID to also serve it on a custom domain.
 * The room reports how many people are watching to the bot at WATCH_PARTY_NOTIFY_URL
 * (default: INTERACTIONS_ORIGIN_URL + /watch/presence, the tunnel to the bot).
 * Rooms live in the Durable Object class WatchRoom (SQLite storage, available on the free plan).
 * The first publish creates it (migration v1); later ones keep its data.
 */
require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');

const WORKER_NAME = process.env.WATCH_WORKER_NAME || 'dc-downloader-watch';
const COMPATIBILITY_DATE = '2026-12-01';
const MIGRATION_TAG = 'v1';
const API = 'https://api.cloudflare.com/client/v4';

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`Falta ${name}`);
  return value;
}

async function cf(url, init, token) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init?.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok && body.success !== false, status: res.status, body };
}

async function main() {
  const token = required('CF_API_TOKEN');
  const accountId = required('CF_ACCOUNT_ID');
  const secret = required('WATCH_PARTY_SECRET');
  if (secret.length < 32) throw new Error('WATCH_PARTY_SECRET debe tener al menos 32 caracteres');

  const origin = String(process.env.INTERACTIONS_ORIGIN_URL || '').trim().replace(/\/+$/, '');
  const notifyUrl = String(process.env.WATCH_PARTY_NOTIFY_URL || '').trim() || (origin ? `${origin}/watch/presence` : '');
  if (notifyUrl && !/^https:\/\//.test(notifyUrl)) throw new Error('WATCH_PARTY_NOTIFY_URL debe ser https');

  const hostname = String(process.env.WATCH_PARTY_HOSTNAME || '').trim();
  const account = `${API}/accounts/${accountId}`;
  const scripts = await cf(`${account}/workers/scripts`, {}, token);
  if (!scripts.ok) throw new Error(`No se pudo listar los Workers (${scripts.status})`);
  const current = (scripts.body.result || []).find((script) => script.id === WORKER_NAME);
  const migrated = current?.migration_tag === MIGRATION_TAG;

  const dir = path.join(__dirname, '..', 'worker');
  const metadata = {
    main_module: 'watch.mjs',
    compatibility_date: COMPATIBILITY_DATE,
    bindings: [
      { type: 'durable_object_namespace', name: 'ROOMS', class_name: 'WatchRoom' },
      { type: 'secret_text', name: 'ORIGIN_SECRET', text: secret },
      ...(notifyUrl ? [{ type: 'plain_text', name: 'NOTIFY_URL', text: notifyUrl }] : []),
      ...(hostname ? [{ type: 'plain_text', name: 'PUBLIC_URL', text: `https://${hostname}` }] : []),
    ],
    ...(migrated ? {} : { migrations: { new_tag: MIGRATION_TAG, new_sqlite_classes: ['WatchRoom'] } }),
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  for (const [name, type] of [
    ['watch.mjs', 'application/javascript+module'],
    ['watch-room.mjs', 'application/javascript+module'],
    ['watch-page.html', 'text/plain'],
  ]) {
    form.append(name, new Blob([fs.readFileSync(path.join(dir, name), 'utf8')], { type }), name);
  }

  const upload = await cf(`${account}/workers/scripts/${WORKER_NAME}`, { method: 'PUT', body: form }, token);
  if (!upload.ok) throw new Error(`Subida rechazada: ${JSON.stringify(upload.body.errors || upload.status)}`);

  const subdomain = await cf(`${account}/workers/scripts/${WORKER_NAME}/subdomain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, previews_enabled: false }),
  }, token);
  if (!subdomain.ok) throw new Error(`No se pudo activar workers.dev: ${JSON.stringify(subdomain.body.errors)}`);

  if (hostname) {
    const domain = await cf(`${account}/workers/domains`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname, service: WORKER_NAME, environment: 'production', zone_id: required('CF_ZONE_ID') }),
    }, token);
    if (!domain.ok) throw new Error(`No se pudo asociar ${hostname}: ${JSON.stringify(domain.body.errors)}`);

    // Only one public address: drop any other custom domain left on this Worker.
    const domains = await cf(`${account}/workers/domains?service=${WORKER_NAME}`, {}, token);
    for (const old of domains.ok ? domains.body.result || [] : []) {
      if (old.service !== WORKER_NAME || old.hostname === hostname) continue;
      const removed = await cf(`${account}/workers/domains/${old.id}`, { method: 'DELETE' }, token);
      console.log(removed.ok ? `Dominio retirado: ${old.hostname}` : `No se pudo retirar ${old.hostname} (${removed.status})`);
    }
  }

  console.log(`Worker ${WORKER_NAME} publicado${migrated ? '' : ' (Durable Object creado)'}`);
  console.log(notifyUrl ? `Contador de personas → ${notifyUrl}` : 'Sin NOTIFY_URL: el botón no mostrará cuántas personas hay');
  if (hostname) console.log(`Dominio: https://${hostname}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
