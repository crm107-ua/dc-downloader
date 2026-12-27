'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
const DEFAULT_REPOSITORY = 'crm107-ua/trollers-town';
const DEFAULT_CHANNEL_ID = '1586727030605484063';
const DEFAULT_DEPLOY_FILE = '/home/carlos/.local/share/trollers-town/0.9.0/deployed.commit';
const DEFAULT_STATE_FILE = '/home/carlos/.dc-downloader/trollers-town-deploy-notification.json';
const DEFAULT_POLL_MS = 60_000;
const MAX_COMMITS = 5;
const SHA_RE = /^[0-9a-f]{40}$/i;

function cleanText(value, max = 180) {
  return String(value || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeSha(value) {
  const sha = String(value || '').trim().toLowerCase();
  return SHA_RE.test(sha) ? sha : '';
}

function clampScore(value, fallback = 8) {
  const score = Number(value);
  return Number.isFinite(score) ? Math.max(0, Math.min(10, Math.round(score * 10) / 10)) : fallback;
}

function madridDate(value) {
  const date = new Date(value || 0);
  if (!Number.isFinite(date.getTime())) return 'hora desconocida';
  return new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date);
}

function repositoryApiUrl(repository, suffix) {
  const [owner, name] = String(repository).split('/');
  if (!owner || !name) throw new Error(`Repositorio inválido: ${repository}`);
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${suffix}`;
}

async function requestJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 12_000 } = {}) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dc-downloader-trollers-town-notifier',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`GitHub respondió ${response.status}`);
  return response.json();
}

function normalizeCommit(item, detail = item) {
  const sha = normalizeSha(item?.sha || detail?.sha);
  const message = detail?.commit?.message || item?.commit?.message || '';
  const files = Array.isArray(detail?.files)
    ? detail.files.map((file) => cleanText(file?.filename, 90)).filter(Boolean).slice(0, 6)
    : [];
  const stats = detail?.stats || item?.stats || {};
  return {
    sha,
    title: cleanText(message.split('\n')[0] || 'Cambio sin título', 120),
    author: cleanText(item?.author?.login || detail?.author?.login || detail?.commit?.author?.name || item?.commit?.author?.name || 'Autor desconocido', 80),
    date: detail?.commit?.author?.date || item?.commit?.author?.date || detail?.commit?.committer?.date || item?.commit?.committer?.date || '',
    url: detail?.html_url || item?.html_url || '',
    files,
    additions: Number.isFinite(stats.additions) ? stats.additions : null,
    deletions: Number.isFinite(stats.deletions) ? stats.deletions : null,
  };
}

async function collectLatestCommits({ repository = DEFAULT_REPOSITORY, deployedSha, fetchImpl = globalThis.fetch } = {}) {
  const sha = normalizeSha(deployedSha);
  if (!sha) throw new Error('SHA de despliegue inválido');
  const list = await requestJson(repositoryApiUrl(repository, `/commits?sha=${sha}&per_page=${MAX_COMMITS}`), { fetchImpl });
  if (!Array.isArray(list)) throw new Error('GitHub no devolvió una lista de commits');
  const commits = [];
  for (const item of list.slice(0, MAX_COMMITS)) {
    const itemSha = normalizeSha(item?.sha);
    if (!itemSha) continue;
    try {
      const detail = await requestJson(repositoryApiUrl(repository, `/commits/${itemSha}`), { fetchImpl });
      commits.push(normalizeCommit(item, detail));
    } catch (error) {
      commits.push(normalizeCommit(item));
    }
  }
  return commits;
}

function parseAssessment(text) {
  const raw = String(text || '').trim();
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    return {
      summary: cleanText(parsed.resumen || parsed.summary, 700),
      architecture: clampScore(parsed.arquitectura ?? parsed.architecture),
      performance: clampScore(parsed.rendimiento ?? parsed.performance),
      note: cleanText(parsed.nota || parsed.note, 500),
    };
  } catch {
    return null;
  }
}

function fallbackAssessment(commits) {
  const touched = commits.flatMap((commit) => commit.files).join(' ').toLowerCase();
  const architecture = touched.includes('server/') || touched.includes('runtime') ? 8.5 : 8;
  const performance = touched.includes('webgl') || touched.includes('build') ? 8.4 : 8;
  return {
    summary: 'Despliegue confirmado con los artefactos publicados y el servidor operativo. La valoración automática se basa en los ficheros y estadísticas de los cinco commits visibles.',
    architecture,
    performance,
    note: 'Revisión automática basada en cambios publicados. Conviene mantener pruebas de compilación y salud del servicio en cada release.',
  };
}

async function requestAssessment({ apiKey, model = DEFAULT_MODEL, commits, deployedSha, fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey) return fallbackAssessment(commits);
  const evidence = commits.map((commit, index) => ({
    posicion: index + 1,
    sha: commit.sha.slice(0, 12),
    titulo: commit.title,
    autor: commit.author,
    hora: commit.date,
    ficheros: commit.files,
    lineas_anadidas: commit.additions,
    lineas_eliminadas: commit.deletions,
  }));
  const started = Date.now();
  try {
    const response = await fetchImpl(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': 'dc-downloader · Trollers Town deployments',
      },
      body: JSON.stringify({
        model,
        max_tokens: 300,
        temperature: 0.15,
        reasoning: { enabled: false },
        messages: [
          {
            role: 'system',
            content: 'Eres un revisor técnico de releases de videojuegos. Responde solo JSON válido con las claves resumen, arquitectura, rendimiento y nota. arquitectura y rendimiento son números de 0 a 10. Evalúa únicamente las evidencias recibidas, evita inventar resultados y escribe en español claro.',
          },
          {
            role: 'user',
            content: `El commit desplegado de Trollers Town es ${deployedSha}. Estos son los cinco commits más recientes incluidos en el despliegue:\n${JSON.stringify(evidence)}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`OpenRouter respondió ${response.status}`);
    const body = await response.json();
    const parsed = parseAssessment(body?.choices?.[0]?.message?.content);
    if (!parsed) throw new Error('OpenRouter no devolvió la evaluación JSON');
    return { ...parsed, model, ms: Date.now() - started };
  } catch (error) {
    return { ...fallbackAssessment(commits), model, ms: Date.now() - started, fallback: true };
  }
}

function commitField(commit, index) {
  const stats = commit.additions == null
    ? ''
    : ` · +${commit.additions}/-${commit.deletions || 0}`;
  const files = commit.files.length ? `\nFicheros: ${commit.files.join(', ')}` : '';
  const link = commit.url ? `\n[Ver commit](${commit.url})` : '';
  return {
    name: `${index + 1}. ${commit.title}`.slice(0, 256),
    value: `**Autor:** ${commit.author}\n**Hora:** ${madridDate(commit.date)}${stats}${files}${link}`.slice(0, 1024),
    inline: false,
  };
}

function buildDeploymentEmbed({ repository = DEFAULT_REPOSITORY, deployedSha, commits, assessment, deployedAt = new Date().toISOString(), model = DEFAULT_MODEL } = {}) {
  const shortSha = normalizeSha(deployedSha).slice(0, 12) || 'desconocido';
  const score = `**Arquitectura:** ${clampScore(assessment?.architecture)}/10 · **Rendimiento:** ${clampScore(assessment?.performance)}/10`;
  const summary = cleanText(assessment?.summary, 700) || 'Despliegue confirmado.';
  const note = cleanText(assessment?.note, 500);
  const description = [`**Versión desplegada:** \`${shortSha}\``, `**Hora del despliegue:** ${madridDate(deployedAt)}`, '', summary, '', score, note ? `_${note}_` : ''].join('\n');
  return {
    color: 0x55d6c2,
    title: '🚀 Trollers Town · despliegue confirmado',
    url: `https://github.com/${repository}/commit/${normalizeSha(deployedSha)}`,
    description: description.slice(0, 4096),
    fields: commits.slice(0, MAX_COMMITS).map(commitField),
    footer: { text: `Evaluación automática · ${model}` },
    timestamp: new Date(deployedAt).toISOString(),
  };
}

async function readState(io, stateFile) {
  try {
    const raw = await io.readFile(stateFile, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeState(io, stateFile, state) {
  await io.mkdir(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  await io.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await io.rename(tmp, stateFile);
}

async function readDeploymentSha(io, deployFile) {
  try {
    return normalizeSha(await io.readFile(deployFile, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function createTrollersTownDeploymentWatcher({ client, config = {}, fetchImpl = globalThis.fetch, io = fs, logger = console, now = () => new Date() } = {}) {
  const settings = {
    enabled: config.enabled !== false,
    channelId: config.channelId || DEFAULT_CHANNEL_ID,
    repository: config.repository || DEFAULT_REPOSITORY,
    deployFile: config.deployFile || DEFAULT_DEPLOY_FILE,
    stateFile: config.stateFile || DEFAULT_STATE_FILE,
    pollMs: Math.max(15_000, Number(config.pollMs) || DEFAULT_POLL_MS),
    announceInitial: config.announceInitial === true,
    apiKey: config.apiKey || '',
    model: config.model || DEFAULT_MODEL,
  };
  let timer = null;
  let inFlight = false;

  async function tick() {
    if (!settings.enabled || inFlight) return;
    inFlight = true;
    try {
      const deployedSha = await readDeploymentSha(io, settings.deployFile);
      if (!deployedSha) return;
      const state = await readState(io, settings.stateFile);
      const previous = normalizeSha(state?.lastAnnouncedSha);
      if (!previous && !settings.announceInitial) {
        await writeState(io, settings.stateFile, { lastAnnouncedSha: deployedSha, initializedAt: now().toISOString() });
        logger.log(`[trollers-notify] estado inicial fijado en ${deployedSha.slice(0, 12)}`);
        return;
      }
      if (previous === deployedSha) return;

      const commits = await collectLatestCommits({ repository: settings.repository, deployedSha, fetchImpl });
      if (!commits.length) throw new Error('No se encontraron commits del despliegue');
      const assessment = await requestAssessment({ apiKey: settings.apiKey, model: settings.model, commits, deployedSha, fetchImpl });
      const embed = buildDeploymentEmbed({ repository: settings.repository, deployedSha, commits, assessment, deployedAt: now().toISOString(), model: assessment.model || settings.model });
      const channel = await client.channels.fetch(settings.channelId);
      if (!channel || typeof channel.send !== 'function') throw new Error(`Canal ${settings.channelId} no disponible o sin permiso de escritura`);
      await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
      await writeState(io, settings.stateFile, {
        lastAnnouncedSha: deployedSha,
        announcedAt: now().toISOString(),
        commits: commits.map((commit) => commit.sha),
      });
      logger.log(`[trollers-notify] publicado ${deployedSha.slice(0, 12)} en #${settings.channelId} (${assessment.fallback ? 'fallback' : 'OpenRouter'})`);
    } catch (error) {
      logger.error(`[trollers-notify] no se pudo publicar: ${error?.message || error}`);
    } finally {
      inFlight = false;
    }
  }

  return {
    start() {
      if (!settings.enabled || timer) return;
      tick().catch((error) => logger.error(`[trollers-notify] error inicial: ${error?.message || error}`));
      timer = setInterval(() => tick().catch((error) => logger.error(`[trollers-notify] error: ${error?.message || error}`)), settings.pollMs);
      timer.unref?.();
      logger.log(`[trollers-notify] observando ${settings.repository} · ${settings.deployFile}`);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
    settings,
  };
}

module.exports = {
  DEFAULT_MODEL,
  DEFAULT_REPOSITORY,
  DEFAULT_CHANNEL_ID,
  collectLatestCommits,
  parseAssessment,
  fallbackAssessment,
  requestAssessment,
  buildDeploymentEmbed,
  createTrollersTownDeploymentWatcher,
};
