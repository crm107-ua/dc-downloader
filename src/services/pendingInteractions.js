const fs = require('node:fs');
const path = require('node:path');
const { ChatInputCommandInteraction, MessageFlags, MessageFlagsBitField } = require('discord.js');

/**
 * Commands that the Cloudflare Worker saved while the bot was off. On boot (and when the Worker
 * says so) the bot takes them from the Worker and runs them with the normal command code. Their
 * Discord token has expired, so replies become messages: public ones in the original channel,
 * ephemeral ones by DM (or in the channel if the user has DMs closed).
 */

const SEEN_LIMIT = 500;
const NO_ACCESS_CODES = new Set([50001, 50013]);
const shortTime = new Intl.DateTimeFormat('es-ES', {
  timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
});

/** Interaction ids already answered live, so a request saved by mistake never runs twice. */
function createSeenStore(file) {
  let ids = [];
  try {
    ids = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(ids)) ids = [];
  } catch {
    ids = [];
  }
  const set = new Set(ids);
  return {
    has: (id) => set.has(id),
    add(id) {
      if (set.has(id)) return;
      set.add(id);
      ids.push(id);
      if (ids.length > SEEN_LIMIT) set.delete(ids.shift());
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(ids));
      } catch (err) {
        console.warn(`[pending] no se pudo guardar ${file}: ${err.message}`);
      }
    },
  };
}

function isEphemeral(options) {
  if (!options || typeof options !== 'object') return false;
  if (options.ephemeral) return true;
  return options.flags != null && new MessageFlagsBitField(options.flags).has(MessageFlags.Ephemeral);
}

function messageOptions(options) {
  if (typeof options === 'string') return { content: options };
  const { flags, ephemeral, fetchReply, withResponse, ...rest } = options || {};
  return rest;
}

function waitLabel(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m` : `${minutes}m`;
}

/**
 * Replace the reply methods of an interaction whose token expired with channel/DM messages.
 * The command code keeps calling reply/deferReply/editReply/followUp/deleteReply as usual.
 */
function makeReplayable(interaction, { queuedAt }) {
  const userId = interaction.user.id;
  const command = `/${interaction.commandName || 'video'}`;
  const notice = `⏳ Procesando el \`${command}\` que <@${userId}> guardó con el servidor apagado (${shortTime.format(queuedAt)})…`;
  let reply = null;
  let warned = false;

  /** The live flow would show this error in the reply; a replay has none, so tell the user by DM. */
  async function warnByDm(err) {
    if (warned) return;
    warned = true;
    const reason = NO_ACCESS_CODES.has(err?.code) ? 'el bot no tiene acceso a ese canal' : err?.message || 'error de Discord';
    await interaction.user.send({
      content: `⚠️ No pude publicar tu \`${command}\` guardado en <#${interaction.channelId}>: ${reason}.`,
    }).catch(() => {});
  }

  async function deliver(options, ephemeral) {
    const payload = { allowedMentions: { users: [userId] }, ...options };
    if (ephemeral) {
      try {
        return await interaction.user.send(payload);
      } catch {
        // DMs closed: fall back to the channel.
      }
    }
    const channel = interaction.channel;
    try {
      if (!channel || typeof channel.send !== 'function') {
        throw new Error('No hay canal para responder a la petición guardada.');
      }
      return await channel.send(payload);
    } catch (err) {
      await warnByDm(err);
      throw err;
    }
  }

  Object.assign(interaction, {
    replayed: true,
    async reply(options) {
      const ephemeral = isEphemeral(options);
      reply = await deliver(messageOptions(options), ephemeral);
      interaction.replied = true;
      interaction.ephemeral = ephemeral;
      return reply;
    },
    async deferReply(options) {
      const ephemeral = isEphemeral(options);
      reply = await deliver({ content: notice }, ephemeral);
      interaction.deferred = true;
      interaction.ephemeral = ephemeral;
      return reply;
    },
    async editReply(options) {
      if (!reply) return interaction.reply(options);
      reply = await reply.edit(messageOptions(options));
      return reply;
    },
    async followUp(options) {
      return deliver(messageOptions(options), isEphemeral(options) || interaction.ephemeral);
    },
    async deleteReply() {
      const current = reply;
      reply = null;
      if (current) await current.delete().catch(() => {});
    },
    async fetchReply() {
      return reply;
    },
  });
  return interaction;
}

/**
 * @param {{
 *   client: import('discord.js').Client,
 *   workerUrl: string,
 *   secret: string,
 *   seen: { has(id: string): boolean, add(id: string): void },
 *   dispatch: (interaction: object, context: { queuedAt: number }) => Promise<void>,
 *   isAvailable?: () => boolean,
 *   fetchImpl?: typeof fetch,
 *   createInteraction?: (client: object, raw: object) => object,
 * }} options
 */
function createPendingInteractions({
  client,
  workerUrl,
  secret,
  seen,
  dispatch,
  isAvailable = () => true,
  fetchImpl = fetch,
  createInteraction = (c, raw) => new ChatInputCommandInteraction(
    c, { entitlements: [], authorizing_integration_owners: {}, ...raw },
  ),
}) {
  const headers = { authorization: `Bearer ${secret}` };
  let running = null;
  let again = false;

  async function drainOnce() {
    const res = await fetchImpl(`${workerUrl}/pending`, { headers });
    if (!res.ok) throw new Error(`la cola respondió ${res.status}`);
    const { items = [] } = await res.json();
    items.sort((a, b) => (a.queuedAt - b.queuedAt) || String(a.key).localeCompare(String(b.key)));
    for (const item of items) {
      if (!isAvailable()) return;
      const raw = item.interaction;
      // Delete before running it: a saved request never runs twice.
      const removed = await fetchImpl(`${workerUrl}/pending/${encodeURIComponent(item.key)}`, {
        method: 'DELETE',
        headers,
      });
      if (!removed.ok) throw new Error(`no se pudo retirar ${item.key}: ${removed.status}`);
      if (!raw?.id || raw.type !== 2) continue;
      if (seen.has(raw.id)) {
        console.log(`[pending] ya atendida en directo req=${raw.id}; se descarta la copia guardada`);
        continue;
      }
      seen.add(raw.id);
      let interaction;
      try {
        interaction = makeReplayable(createInteraction(client, raw), { queuedAt: item.queuedAt });
      } catch (err) {
        console.error(`[pending] petición guardada ilegible req=${raw.id}: ${err.message}`);
        continue;
      }
      console.log(
        `[pending] reanudando /${raw.data?.name} req=${raw.id} espera=${waitLabel(Date.now() - item.queuedAt)}`
      );
      // Do not wait: a command may wait for the user (carousel) and the job queue orders the work.
      dispatch(interaction, { queuedAt: item.queuedAt }).catch((err) => {
        console.error(`[pending] error en req=${raw.id}:`, err.message || err);
      });
    }
  }

  function drain() {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await drainOnce();
      } while (again);
    })()
      .catch((err) => console.warn(`[pending] no se pudo leer la cola: ${err.message || err}`))
      .finally(() => {
        running = null;
      });
    return running;
  }

  return { drain };
}

module.exports = { createPendingInteractions, createSeenStore, makeReplayable, waitLabel };
