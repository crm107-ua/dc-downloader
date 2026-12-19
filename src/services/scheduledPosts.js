const fs = require('node:fs/promises');
const path = require('node:path');
const { isGuildAllowed } = require('../config');
const { resolveGifLink } = require('../providers/gifLinks');
const { emitAudit } = require('../utils/audit');
const { isBotUnavailable } = require('../utils/botAvailability');
const { formatTimestamp, withRequestContext } = require('../utils/logger');
const { authorCard, mediaAttachment, spoilerLink } = require('../utils/publication');
const { CREDIT, gifImageUrl } = require('./gifCatalog');
const { buildObjectKey, uploadFile } = require('./r2Storage');

const ID = /^\d{17,20}$/;
const MEDIA = /^media(?:-[1-9]\d*)?\.(?:mp4|jpe?g|png|gif|webp)$/;
const SENT = /^sent-\d{17,20}$/;
const POLL_MS = 2000;

async function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function writeJob(directory, job) {
  const pending = path.join(directory, 'post.json.next');
  await fs.writeFile(pending, JSON.stringify(job), { encoding: 'utf8', mode: 0o600, flush: true });
  await fs.rename(pending, path.join(directory, 'post.json'));
  await syncDirectory(directory);
}

/** Who asked for the post and what it carries, for `[audit] programado.*` lines. */
function jobAuditFields(job) {
  const attachments = job.attachments ?? (job.media ? [job.media] : []);
  return {
    req: job.id,
    usuario: job.requestedBy?.username,
    usuario_id: job.requestedBy?.id,
    nombre: job.author?.name,
    servidor_id: job.guildId,
    canal_id: job.channelId,
    programado_para: formatTimestamp(new Date(job.dueAt)),
    contenido: [
      job.text ? 'texto' : null,
      ...attachments.map((media) => (media.delivery === 'r2' ? 'video-r2' : path.extname(media.name).slice(1))),
      job.gifUrl || job.gifEmoji ? 'gif' : null,
    ].filter(Boolean).join(',') || 'vacío',
  };
}

async function removeSent(directory) {
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch((err) => {
    console.warn(`[schedule] cleanup job=${path.basename(directory)} reason=${err.code || err.name}`);
  });
}

function createScheduledPosts(client, config, { now = Date.now, upload = uploadFile } = {}) {
  const directory = path.resolve(config.scheduleDir);
  const temp = path.resolve(config.tempDir);
  let initializing;
  let timer;
  let active;

  function initialize() {
    initializing ??= (async () => {
      const relative = path.relative(temp, directory);
      if (!relative || (!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`) && relative !== '..')) {
        throw new Error('SCHEDULE_DIR debe estar fuera de TEMP_DIR.');
      }
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const jobDir = path.join(directory, entry.name);
        if (SENT.test(entry.name)) await removeSent(jobDir);
        if (/^writing-\d{17,20}$/.test(entry.name)) await fs.rm(jobDir, { recursive: true, force: true });
      }
    })().catch((err) => {
      initializing = null;
      throw err;
    });
    return initializing;
  }

  async function send(job, jobDir) {
    if (!isGuildAllowed(job.guildId, config)) throw new Error('Servidor fuera de la allowlist.');
    const channel = await client.channels.fetch(job.channelId);
    if (channel?.guildId !== job.guildId || typeof channel.send !== 'function') {
      throw new Error('Canal de publicación no disponible.');
    }

    const card = authorCard(job.author, job.text);
    const gifImage = gifImageUrl(job.gifEmoji);
    if (gifImage) card.setImage(gifImage).setFooter({ text: CREDIT });
    const sendOptions = {
      allowedMentions: { parse: [] },
      nonce: job.id,
      enforceNonce: true,
    };
    const payload = { ...sendOptions };
    if (job.gifUrl) {
      // Older jobs may still hold the share page instead of the GIF URL.
      job.gifUrl = await resolveGifLink(job.gifUrl, config.klipyApiKey).catch(() => job.gifUrl);
      payload.content = job.gifUrl;
    }
    const attachments = job.attachments ?? (job.media ? [job.media] : []);
    for (const [index, media] of attachments.entries()) {
      if (!MEDIA.test(media.name)) throw new Error('Archivo programado inválido.');
      const file = path.join(jobDir, media.name);
      if (media.delivery === 'r2') {
        const { publicUrl } = await upload(config, file, media.key, {
          signal: AbortSignal.timeout(120000),
        });
        payload.content = spoilerLink(publicUrl, job.spoiler);
      } else {
        const { size } = await fs.stat(file);
        if (size > config.maxFileSizeBytes) throw new Error('El adjunto supera el límite configurado.');
        const name = attachments.length > 1 ? `programado-${index + 1}` : 'programado';
        (payload.files ??= []).push(mediaAttachment(file, name, job.spoiler));
      }
    }
    const cardPayload = { ...sendOptions, embeds: [card] };
    if (!payload.content && !payload.files?.length) {
      await channel.send(cardPayload);
      return;
    }

    if (!job.authorSent) {
      await channel.send({ ...cardPayload, nonce: `${job.id}-card` });
      job.authorSent = true;
      await writeJob(jobDir, job);
    }
    await channel.send(payload);
  }

  async function scan() {
    const jobs = [];
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const jobDir = path.join(directory, entry.name);
      if (SENT.test(entry.name)) await removeSent(jobDir);
      if (!ID.test(entry.name)) continue;
      try {
        const job = JSON.parse(await fs.readFile(path.join(jobDir, 'post.json'), 'utf8'));
        if (job.id === entry.name && job.dueAt <= now() && job.retryAt <= now()) jobs.push(job);
      } catch (err) {
        console.warn(`[schedule] cannot read job=${entry.name} reason=${err.code || err.name}`);
      }
    }
    jobs.sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id));

    for (const job of jobs) {
      if (!timer || isBotUnavailable() || !client.isReady()) break;
      const jobDir = path.join(directory, job.id);
      const sentDir = path.join(directory, `sent-${job.id}`);
      const context = { req: job.id, user: job.requestedBy?.username };
      try {
        await withRequestContext(context, () => send(job, jobDir));
        await fs.rename(jobDir, sentDir);
      } catch (err) {
        job.attempts += 1;
        job.retryAt = now() + Math.min(900000, 15000 * 2 ** Math.min(job.attempts - 1, 6));
        await writeJob(jobDir, job);
        console.warn(`[schedule] retry job=${job.id} attempt=${job.attempts} reason=${err.code || err.name}`);
        emitAudit('WARN', 'programado.reintento', {
          ...jobAuditFields(job),
          intento: job.attempts,
          reintento: formatTimestamp(new Date(job.retryAt)),
          error_codigo: err.code || err.name,
          error: err.message,
        });
        continue;
      }
      await syncDirectory(directory);
      await removeSent(sentDir);
      const lateMs = Math.max(0, now() - job.dueAt);
      console.log(`[schedule] sent job=${job.id} lateMs=${lateMs}`);
      emitAudit('INFO', 'programado.publicado', {
        ...jobAuditFields(job),
        retraso: `${(lateMs / 1000).toFixed(1)}s`,
        intentos: job.attempts + 1,
        estado: 'ok',
      });
    }
  }

  function dispatchDue() {
    if (timer && !active && client.isReady() && !isBotUnavailable()) {
      active = scan()
        .catch((err) => console.error(`[schedule] scan failed: ${err.code || err.name}`))
        .finally(() => { active = null; });
    }
    return active;
  }

  return {
    async start() {
      await initialize();
      timer ??= setInterval(dispatchDue, POLL_MS).unref();
      return dispatchDue();
    },
    stop() {
      clearInterval(timer);
      timer = null;
      return Promise.resolve(active);
    },
    async schedule(post, media) {
      await initialize();
      if (![post.id, post.guildId, post.channelId].every((id) => ID.test(id)) || !Number.isFinite(post.dueAt)) {
        throw new Error('La publicación necesita un canal de servidor y una hora válidos.');
      }
      const incoming = path.join(directory, `writing-${post.id}`);
      await fs.mkdir(incoming, { mode: 0o700 });
      try {
        const job = { ...post, attempts: 0, retryAt: 0 };
        const results = Array.isArray(media) ? media : media ? [media] : [];
        const attachments = [];
        for (const [index, result] of results.entries()) {
          if (!result.filePath) throw new Error('El archivo programado no está disponible.');
          const ext = result.delivery === 'r2' ? '.mp4' : path.extname(result.filePath).toLowerCase();
          const suffix = results.length > 1 ? `-${index + 1}` : '';
          const name = `media${suffix}${ext}`;
          if (!MEDIA.test(name)) throw new Error('El formato del archivo no se puede programar.');
          const attachment = { name, delivery: result.delivery };
          if (result.delivery === 'r2') attachment.key = buildObjectKey(`scheduled-${post.id}`);
          const target = path.join(incoming, name);
          await fs.copyFile(result.filePath, target);
          const handle = await fs.open(target, 'r+');
          try { await handle.sync(); } finally { await handle.close(); }
          attachments.push(attachment);
        }
        if (attachments.length === 1) job.media = attachments[0];
        if (attachments.length > 1) job.attachments = attachments;
        await writeJob(incoming, job);
        await fs.rename(incoming, path.join(directory, post.id));
        await syncDirectory(directory);
      } catch (err) {
        await fs.rm(incoming, { recursive: true, force: true });
        throw err;
      }
      dispatchDue();
      console.log(`[schedule] saved job=${post.id} due=${new Date(post.dueAt).toISOString()}`);
    },
  };
}

module.exports = { createScheduledPosts };
