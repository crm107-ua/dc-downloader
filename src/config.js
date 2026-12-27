const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  resolveProviderByUrl,
  resolveProviderByHost,
  supportedLabelsForError,
  allHosts,
} = require('./providers');

function parseIdList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Absolute path of an optional file; `missing` when it is configured but absent. */
function optionalFile(value) {
  const raw = String(value || '').trim();
  if (!raw) return { file: '', missing: false };
  const file = path.resolve(raw);
  return fs.existsSync(file) ? { file, missing: false } : { file: '', missing: true };
}

function getConfig() {
  // Global max duration (all providers). Attachment path only used for clips ≤ R2_LONG_VIDEO_SECONDS.
  const maxDuration = Number(process.env.MAX_DURATION_SECONDS || 1800);
  const maxFileSizeMb = Number(process.env.MAX_FILE_SIZE_MB || 10);
  const maxUploadVideoBytes = Math.floor(Number(process.env.MAX_UPLOAD_VIDEO_MB || 200) * 1024 * 1024);
  const tempDir = process.env.TEMP_DIR || './temp';
  const tempMaxAgeHours = Number(process.env.TEMP_MAX_AGE_HOURS || 24);
  const r2LongVideoSeconds = Number(process.env.R2_LONG_VIDEO_SECONDS || 300);
  // Soft cap under Cloudflare free 10 GB (FIFO eviction when exceeded).
  const r2MaxStorageGb = Number(process.env.R2_MAX_STORAGE_GB || 9);

  // Preferred: DISCORD_ALLOWED_GUILD_IDS=id1,id2
  // Backward-compatible fallbacks for older .env names
  const allowedGuildIds = [
    ...parseIdList(process.env.DISCORD_ALLOWED_GUILD_IDS),
    ...parseIdList(process.env.DISCORD_GUILD_ID),
    ...parseIdList(process.env.DISCORD_CHANNEL_ID),
    ...parseIdList(process.env.DISCORD_CHANNEL_ID_2),
    ...parseIdList(process.env.DICORD_CHANNEL_ID),
    ...parseIdList(process.env.DICORD_CHANNEL_ID_2),
  ];
  const uniqueGuildIds = [...new Set(allowedGuildIds)];

  const r2AccessKeyId = process.env.R2_ACCESS_KEY_ID || '';
  const r2SecretAccessKey = process.env.R2_SECRET_ACCESS_KEY || '';
  const r2Bucket = process.env.R2_BUCKET || '';
  const r2Endpoint = process.env.R2_ENDPOINT || '';
  const r2PublicBaseUrl = process.env.R2_PUBLIC_BASE_URL || '';
  const r2EnabledFlag = String(process.env.R2_ENABLED || '').trim();
  const r2Enabled =
    (r2EnabledFlag === '1' || /^true$/i.test(r2EnabledFlag)) &&
    Boolean(r2AccessKeyId && r2SecretAccessKey && r2Bucket && r2Endpoint && r2PublicBaseUrl);

  const maxDurationSeconds = Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : 1800;
  const longThreshold =
    Number.isFinite(r2LongVideoSeconds) && r2LongVideoSeconds > 0 ? r2LongVideoSeconds : 300;
  const maxStorageGb =
    Number.isFinite(r2MaxStorageGb) && r2MaxStorageGb > 0 ? r2MaxStorageGb : 9;

  const offlineRaw = String(process.env.BOT_OFFLINE || process.env.MAINTENANCE_MODE || '')
    .trim()
    .toLowerCase();
  const botOffline =
    offlineRaw === '1' || offlineRaw === 'true' || offlineRaw === 'yes' || offlineRaw === 'on';

  const youtubeCookies = optionalFile(process.env.YOUTUBE_COOKIES_FILE);
  const scheduleDir = process.env.SCHEDULE_DIR || path.join(os.homedir(), '.dc-downloader', 'scheduled');
  const interactionsSecret = String(process.env.INTERACTIONS_SECRET || '').trim();
  const interactionsWorkerUrl = String(process.env.INTERACTIONS_WORKER_URL || '').trim().replace(/\/+$/, '');
  const interactionsPort = Number(process.env.INTERACTIONS_PORT || 8793);
  const watchPartyUrl = String(process.env.WATCH_PARTY_URL || '').trim().replace(/\/+$/, '');
  const watchPartySecret = String(process.env.WATCH_PARTY_SECRET || '').trim();
  // Where the bot creates rooms; defaults to the public address. Useful when the public domain
  // sits behind a Cloudflare challenge that would block server-to-server calls.
  const watchPartyApiUrl = String(process.env.WATCH_PARTY_API_URL || '').trim().replace(/\/+$/, '') || watchPartyUrl;
  const deploymentNotifyEnabled = !/^(0|false|no|off)$/i.test(String(process.env.TROLLERS_TOWN_DEPLOY_NOTIFY || '1').trim());
  const deploymentNotifyPollMs = Number(process.env.TROLLERS_TOWN_DEPLOY_NOTIFY_POLL_MS || 60_000);
  const deploymentNotifyInitial = /^(1|true|yes|on)$/i.test(String(process.env.TROLLERS_TOWN_DEPLOY_NOTIFY_INITIAL || '').trim());

  return {
    token: process.env.DISCORD_BOT_TOKEN,
    clientId: process.env.DISCORD_CLIENT_ID,
    allowedGuildIds: uniqueGuildIds,
    // Manual maintenance: replies "Servidor apagado…" to all slash commands.
    botOffline,
    cookiesFile: process.env.COOKIES_FILE || '',
    cookiesFromBrowser: process.env.COOKIES_FROM_BROWSER || '',
    // Last-resort YouTube session: used only after the anonymous routes fail.
    youtubeCookiesFile: youtubeCookies.file,
    youtubeCookiesMissing: youtubeCookies.missing,
    maxDurationSeconds,
    maxFileSizeMb: Number.isFinite(maxFileSizeMb) ? maxFileSizeMb : 10,
    maxFileSizeBytes: Math.floor((Number.isFinite(maxFileSizeMb) ? maxFileSizeMb : 10) * 1024 * 1024),
    maxUploadVideoBytes: Number.isSafeInteger(maxUploadVideoBytes) && maxUploadVideoBytes > 0
      ? maxUploadVideoBytes
      : 200 * 1024 * 1024,
    tempDir,
    scheduleDir,
    // Commands arrive through the Cloudflare Worker when both are set (see docs/interactions.md).
    interactions: {
      enabled: interactionsSecret.length >= 32 && /^https:\/\//.test(interactionsWorkerUrl),
      secret: interactionsSecret,
      workerUrl: interactionsWorkerUrl,
      port: Number.isInteger(interactionsPort) && interactionsPort > 0 ? interactionsPort : 8793,
      tunnelToken: String(process.env.CLOUDFLARED_TUNNEL_TOKEN || '').trim(),
      cloudflaredBin: process.env.CLOUDFLARED_BIN || 'cloudflared',
      seenFile: path.join(path.dirname(path.resolve(scheduleDir)), 'interactions-seen.json'),
    },
    // «Ver juntos» rooms for posted videos (worker/watch.mjs, docs/watch-party.md).
    watchParty: {
      enabled: watchPartySecret.length >= 32 && /^https:\/\//.test(watchPartyUrl) && /^https:\/\//.test(watchPartyApiUrl),
      url: watchPartyUrl,
      apiUrl: watchPartyApiUrl,
      secret: watchPartySecret,
    },
    // Aviso automático del último despliegue correcto de Trollers Town.
    trollersTownDeployments: {
      enabled: deploymentNotifyEnabled,
      channelId: String(process.env.TROLLERS_TOWN_UPDATES_CHANNEL_ID || '1586727030605484063').trim(),
      repository: String(process.env.TROLLERS_TOWN_REPOSITORY || 'crm107-ua/trollers-town').trim(),
      deployFile: String(process.env.TROLLERS_TOWN_DEPLOY_FILE || '/home/carlos/.local/share/trollers-town/0.9.0/deployed.commit').trim(),
      stateFile: String(process.env.TROLLERS_TOWN_DEPLOY_STATE_FILE || path.join(os.homedir(), '.dc-downloader', 'trollers-town-deploy-notification.json')).trim(),
      pollMs: Number.isFinite(deploymentNotifyPollMs) ? deploymentNotifyPollMs : 60_000,
      announceInitial: deploymentNotifyInitial,
      apiKey: String(process.env.OPENROUTER_API_KEY || '').trim(),
      model: String(process.env.OPENROUTER_MODEL || '').trim() || undefined,
    },
    // Plain-language explanation of uncontrolled failures (src/services/errorExplainer.js).
    errorExplainer: {
      apiKey: String(process.env.OPENROUTER_API_KEY || '').trim(),
      model: String(process.env.OPENROUTER_MODEL || '').trim() || undefined,
    },
    klipyApiKey: process.env.KLIPY_API_KEY?.trim() || '',
    tempMaxAgeHours: Number.isFinite(tempMaxAgeHours) && tempMaxAgeHours > 0 ? tempMaxAgeHours : 24,
    // Long videos (> threshold) go to Cloudflare R2 at high quality (no 10 MB compress).
    r2Enabled,
    r2AccountId: process.env.R2_ACCOUNT_ID || '',
    r2AccessKeyId,
    r2SecretAccessKey,
    r2Bucket,
    r2Endpoint,
    r2PublicBaseUrl: String(r2PublicBaseUrl).replace(/\/+$/, ''),
    r2LongVideoSeconds: longThreshold,
    // Same hard cap for attachment and R2 paths (default 30 min).
    maxDurationR2Seconds: maxDurationSeconds,
    r2MaxStorageGb: maxStorageGb,
    r2MaxStorageBytes: Math.floor(maxStorageGb * 1024 * 1024 * 1024),
  };
}

function isGuildAllowed(guildId, config = getConfig()) {
  if (!guildId) return false;
  const allowed = config.allowedGuildIds || [];
  // Empty allowlist = unrestricted (any guild the bot is in)
  if (!allowed.length) return true;
  return allowed.includes(String(guildId));
}

function isGuildAllowlistEnabled(config = getConfig()) {
  return (config.allowedGuildIds || []).length > 0;
}

function parseAllowedUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('URL inválida.');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('La URL debe usar http o https.');
  }

  const provider = resolveProviderByHost(parsed.hostname);
  if (!provider) {
    throw new Error(
      `Plataforma no soportada. Usa enlaces de: ${supportedLabelsForError()}.`
    );
  }

  // Let providers reject unsupported paths early (e.g. Spotify album/playlist).
  if (typeof provider.normalizeUrl === 'function') {
    return provider.normalizeUrl(parsed.toString());
  }

  return parsed.toString();
}

/** @deprecated Prefer resolveProviderByUrl — kept for callers that only need the id */
function detectPlatform(urlString) {
  const provider = resolveProviderByUrl(urlString);
  return provider ? provider.id : 'unknown';
}

module.exports = {
  getConfig,
  isGuildAllowed,
  isGuildAllowlistEnabled,
  parseAllowedUrl,
  detectPlatform,
  allHosts,
};
