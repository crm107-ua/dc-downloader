const fs = require('node:fs/promises');
const path = require('node:path');
const { isGuildAllowed } = require('../config');
const { isBotUnavailable } = require('../utils/botAvailability');
const { authorCard, mediaAttachment, spoilerLink } = require('../utils/publication');
const { buildObjectKey, uploadFile } = require('./r2Storage');

const ID = /^\d{17,20}$/;
const MEDIA = /^media\.(?:mp4|jpe?g|png|gif|webp)$/;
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
        if (entry.isDirectory() && /^(?:writing|sent)-\d{17,20}$/.test(entry.name)) {
          await fs.rm(path.join(directory, entry.name), { recursive: true, force: true });
        }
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

    const payload = {
      embeds: [authorCard(job.author, job.text)],
      allowedMentions: { parse: [] },
      nonce: job.id,
      enforceNonce: true,
    };
    if (job.media) {
      if (!MEDIA.test(job.media.name)) throw new Error('Archivo programado inválido.');
      const file = path.join(jobDir, job.media.name);
      if (job.media.delivery === 'r2') {
        const { publicUrl } = await upload(config, file, job.media.key, {
          signal: AbortSignal.timeout(120000),
        });
        payload.content = spoilerLink(publicUrl, job.spoiler);
      } else {
        const { size } = await fs.stat(file);
        if (size > config.maxFileSizeBytes) throw new Error('El adjunto supera el límite configurado.');
        payload.files = [mediaAttachment(file, 'programado', job.spoiler)];
      }
    }
    await channel.send(payload);
  }

  async function scan() {
    const jobs = [];
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ID.test(entry.name)) continue;
      const jobDir = path.join(directory, entry.name);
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
      try {
        await send(job, jobDir);
        await fs.rename(jobDir, sentDir);
      } catch (err) {
        job.attempts += 1;
        job.retryAt = now() + Math.min(900000, 15000 * 2 ** Math.min(job.attempts - 1, 6));
        await writeJob(jobDir, job);
        console.warn(`[schedule] retry job=${job.id} attempt=${job.attempts} reason=${err.code || err.name}`);
        continue;
      }
      await syncDirectory(directory);
      await fs.rm(sentDir, { recursive: true, force: true }).catch((err) => {
        console.warn(`[schedule] cleanup job=${job.id} reason=${err.code || err.name}`);
      });
      console.log(`[schedule] sent job=${job.id} lateMs=${Math.max(0, now() - job.dueAt)}`);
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
    async schedule(post, result) {
      await initialize();
      if (![post.id, post.guildId, post.channelId].every((id) => ID.test(id)) || !Number.isFinite(post.dueAt)) {
        throw new Error('La publicación necesita un canal de servidor y una hora válidos.');
      }
      const incoming = path.join(directory, `writing-${post.id}`);
      await fs.mkdir(incoming, { mode: 0o700 });
      try {
        const job = { ...post, attempts: 0, retryAt: 0 };
        if (result?.filePath) {
          const ext = result.delivery === 'r2' ? '.mp4' : path.extname(result.filePath).toLowerCase();
          const name = `media${ext}`;
          if (!MEDIA.test(name)) throw new Error('El formato del archivo no se puede programar.');
          job.media = { name, delivery: result.delivery };
          if (result.delivery === 'r2') job.media.key = buildObjectKey(`scheduled-${post.id}`);
          const target = path.join(incoming, name);
          await fs.copyFile(result.filePath, target);
          const handle = await fs.open(target, 'r+');
          try { await handle.sync(); } finally { await handle.close(); }
        } else if (result) {
          throw new Error('El archivo programado no está disponible.');
        }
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
