/**
 * «Ver juntos»: after /video posts a video, the bot opens a room in the watch Worker
 * (worker/watch.mjs) and adds a link button to the message. A failure here never affects
 * the delivery: the video stays posted, only without the button.
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_TIMEOUT_MS = 5000;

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

function watchButtonRow(roomUrl) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(roomUrl).setLabel('Ver juntos').setEmoji('🍿')
  );
}

let shared;
function sharedWatchParty() {
  if (!shared) {
    const { getConfig } = require('../config');
    const { enabled, url, secret } = getConfig().watchParty;
    shared = createWatchParty(enabled ? { url, secret } : {});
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
  createWatchParty,
  offerWatchParty,
  watchButtonRow,
};
