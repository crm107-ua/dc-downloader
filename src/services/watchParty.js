/**
 * «Ver juntos»: after /video posts a video, the bot opens a room in the watch Worker
 * (worker/watch.mjs) and adds a link button to the message. A failure here never affects
 * the delivery: the video stays posted, only without the button.
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_TIMEOUT_MS = 5000;
const PRESENCE_DELAY_MS = 1500;
const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
const SNOWFLAKE = /^\d{17,20}$/;
const MAX_TRACKED = 500;

/** Discord attachment URLs carry their expiry as `ex` (hex Unix seconds). */
function attachmentExpiry(url) {
  try {
    const seconds = parseInt(new URL(url).searchParams.get('ex') || '', 16);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function createWatchParty({ url, secret, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const enabled = Boolean(url && secret);

  async function createRoom(details) {
    if (!enabled) return null;
    try {
      const res = await fetchImpl(`${url}/rooms`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(details),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        console.warn(`[watch] la sala no se creó (HTTP ${res.status})`);
        return null;
      }
      const body = await res.json();
      return typeof body?.url === 'string' && body.url.startsWith('https://') ? body.url : null;
    } catch (err) {
      console.warn(`[watch] la sala no se creó (${err?.name || 'error'})`);
      return null;
    }
  }

  return { enabled, createRoom };
}

/** «🍿 Ver juntos», or «🍿 Ver juntos · 3 viendo» while someone is in the room. */
function watchButtonRow(roomUrl, viewers = 0) {
  const label = viewers > 0 ? `Ver juntos · ${viewers} viendo` : 'Ver juntos';
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(roomUrl).setLabel(label).setEmoji('🍿')
  );
}

/**
 * Keeps the button label in step with the room. Updates for the same message are grouped
 * for `delayMs` (people often join together; Discord limits message edits), and nothing is
 * edited when the number did not change. An expired room loses its button.
 */
function createPresenceUpdater({ client, baseUrl, isAllowedGuild = () => true, delayMs = PRESENCE_DELAY_MS }) {
  const waiting = new Map();
  const shown = new Map();
  const latest = new Map(); // messageId → { room, seq } of the newest update received

  async function flush(messageId) {
    const update = waiting.get(messageId);
    waiting.delete(messageId);
    const value = update.expired ? 'cerrada' : update.viewers;
    if (shown.get(messageId) === value) return;
    try {
      const channel = await client.channels.fetch(update.channelId);
      if (!channel?.messages || !isAllowedGuild(channel.guildId)) return;
      const components = update.expired ? [] : [watchButtonRow(`${baseUrl}/w/${update.room}`, update.viewers)];
      await channel.messages.edit(messageId, { components });
      shown.delete(messageId);
      if (!update.expired) shown.set(messageId, value);
      if (shown.size > MAX_TRACKED) shown.delete(shown.keys().next().value);
      console.log(`[watch] botón actualizado viendo=${value}`);
    } catch (err) {
      console.warn(`[watch] no se pudo actualizar el botón (${err?.code || err?.name || 'error'})`);
    }
  }

  /** Returns false (and ignores it) when the update is malformed. */
  function handle(update) {
    const viewers = Number(update?.viewers);
    if (!ROOM_ID.test(update?.room) || !SNOWFLAKE.test(update?.channelId) || !SNOWFLAKE.test(update?.messageId)) return false;
    if (!Number.isInteger(viewers) || viewers < 0 || viewers > 1000) return false;
    const clean = { room: update.room, channelId: update.channelId, messageId: update.messageId, viewers, expired: update.expired === true };
    // Two people leaving together send two updates that can cross on the way: keep the newest.
    const seq = Number(update.seq);
    if (Number.isFinite(seq)) {
      const prev = latest.get(clean.messageId);
      if (prev && prev.room === clean.room && seq <= prev.seq) return true;
      latest.delete(clean.messageId);
      latest.set(clean.messageId, { room: clean.room, seq });
      if (latest.size > MAX_TRACKED) latest.delete(latest.keys().next().value);
    }
    const queued = waiting.has(clean.messageId);
    waiting.set(clean.messageId, clean);
    if (!queued) setTimeout(() => flush(clean.messageId), delayMs);
    return true;
  }

  return { handle };
}

let shared;
function sharedWatchParty() {
  if (!shared) {
    const { getConfig } = require('../config');
    const { enabled, apiUrl, secret } = getConfig().watchParty;
    shared = createWatchParty(enabled ? { url: apiUrl, secret } : {});
  }
  return shared;
}

/**
 * Opens a room for the video in `message` and adds the «🍿 Ver juntos» button.
 * Returns true when the button was added. Never throws.
 */
async function offerWatchParty(message, { result, requesterName, avatarUrl, sourceUrl, spoiler }, party = sharedWatchParty()) {
  try {
    if (!party.enabled || !message || result?.mediaType !== 'video') return false;
    const videoUrl = result.delivery === 'r2' ? result.publicUrl : message.attachments?.first()?.url;
    if (!videoUrl) return false;
    const roomUrl = await party.createRoom({
      videoUrl,
      title: result.title,
      provider: result.providerLabel,
      requester: requesterName,
      avatar: avatarUrl,
      sourceUrl,
      duration: result.durationSeconds,
      spoiler: Boolean(spoiler),
      expiresAt: result.delivery === 'r2' ? undefined : attachmentExpiry(videoUrl),
      notify: message.id && message.channelId ? { channelId: message.channelId, messageId: message.id } : undefined,
    });
    if (!roomUrl) return false;
    await message.edit({ components: [watchButtonRow(roomUrl)] });
    console.log('[watch] sala creada');
    return true;
  } catch (err) {
    console.warn(`[watch] no se pudo añadir el botón (${err?.code || err?.name || 'error'})`);
    return false;
  }
}

module.exports = {
  attachmentExpiry,
  createPresenceUpdater,
  createWatchParty,
  offerWatchParty,
  watchButtonRow,
};
