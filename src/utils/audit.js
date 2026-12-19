/**
 * One `[audit]` line per job event in the PM2 out log (failures too), e.g.
 *
 *   19/12/2026 12:45:11 CET | INFO  | [audit] video.enviado req=… usuario=carlos usuario_id=… …
 *
 * Fields are logfmt: key=value, quoted when the value has spaces. The pipeline
 * fills `audit.media` (duration, source, output, encode) as it learns facts, so a
 * failure still records everything known up to that point. The raw error goes to
 * the error log with the same req.
 */
const { write } = require('./logger');

const STAGE_LABELS = {
  queued: 'cola',
  metadata: 'metadatos',
  download: 'descarga',
  compress: 'compresion',
  r2Upload: 'r2',
  discord: 'discord',
};
const DELIVERY_LABELS = { attachment: 'adjunto', r2: 'r2' };
const PROGRAMMING_ERRORS = new Set(['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError']);

function formatValue(value) {
  const text = String(value);
  return /^[^\s"=]+$/.test(text) ? text : JSON.stringify(text);
}

/** logfmt; empty values are omitted so each line only carries known facts. */
function formatFields(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${formatValue(value)}`)
    .join(' ');
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)}MB`;
const kbps = (bitsPerSecond) => `${Math.round(bitsPerSecond / 1000)}kbps`;

function mediaDuration(value) {
  const total = Number(value);
  if (!(total > 0)) return undefined;
  if (total < 60) return `${total.toFixed(1)}s`;
  const minutes = Math.floor(total / 60);
  return `${minutes}m${String(Math.round(total - minutes * 60)).padStart(2, '0')}s`;
}

/** `1920x1080 h264 30fps 1803kbps 12.40MB` from a probe summary. */
function describeStream(stream, durationSeconds) {
  if (!stream) return undefined;
  const bitRate = stream.bitRate || (stream.sizeBytes && durationSeconds > 0
    ? (stream.sizeBytes * 8) / durationSeconds
    : 0);
  return [
    stream.width && stream.height ? `${stream.width}x${stream.height}` : null,
    stream.codec,
    stream.fps ? `${Math.round(stream.fps * 100) / 100}fps` : null,
    bitRate ? kbps(bitRate) : null,
    stream.sizeBytes ? megabytes(stream.sizeBytes) : null,
  ].filter(Boolean).join(' ') || undefined;
}

/** `x264 veryfast intento=1/4 pasadas=1 objetivo=1416kbps(v1320+a96) 46.3s`. */
function describeEncode(encode) {
  if (!encode) return undefined;
  if (encode.mode === 'copy') return `copia-sin-recodificar ${seconds(encode.elapsedMs || 0)}`;
  return [
    encode.mode === 'hosted' ? 'x264-r2' : 'x264',
    encode.preset,
    encode.attempt ? `intento=${encode.attempt}/${encode.attempts}` : null,
    encode.passes ? `pasadas=${encode.passes}` : null,
    encode.rescue ? `rescate=${encode.rescue}` : null,
    encode.videoKbps ? `objetivo=${encode.videoKbps + encode.audioKbps}kbps(v${encode.videoKbps}+a${encode.audioKbps})` : null,
    encode.elapsedMs != null ? seconds(encode.elapsedMs) : null,
  ].filter(Boolean).join(' ');
}

function compressionRatio(media) {
  const input = media.source?.sizeBytes;
  const output = media.output?.sizeBytes;
  return input > 0 && output > 0 ? `${(input / output).toFixed(2)}x` : undefined;
}

/** Signed CDN URLs (googlevideo, Discord attachments) keep host and path only. */
function redactSignedUrls(text) {
  return String(text).replace(/(https?:\/\/[^\s'"?]+)\?[^\s'"]*/g, '$1?…');
}

function errorDetail(err) {
  if (!err) return 'error desconocido';
  const parts = [redactSignedUrls(err.message || err).slice(-2000)];
  if (err.cause?.message) parts.push(`causa: ${redactSignedUrls(err.cause.message).slice(-1000)}`);
  if (PROGRAMMING_ERRORS.has(err.name) && err.stack) parts.push(err.stack);
  return parts.join('\n');
}

function actorFields(interaction) {
  return {
    usuario: interaction.user?.username,
    usuario_id: interaction.user?.id,
    nombre: interaction.member?.displayName || interaction.user?.globalName,
    servidor: interaction.guild?.name,
    servidor_id: interaction.guildId,
    canal: interaction.channel?.name,
    canal_id: interaction.channelId,
  };
}

function formatFlags(flags = {}) {
  const active = Object.entries(flags)
    .filter(([, value]) => value !== undefined && value !== null && value !== false && value !== '')
    .map(([key, value]) => (value === true ? key : `${key}:${value}`));
  return active.length ? active.join(',') : 'ninguno';
}

/** Audit lines skip the request prefix: they already carry req and user. */
function emitAudit(level, event, fields) {
  write(level, `[audit] ${event} ${formatFields(fields)}`, { stream: 'stdout', context: null });
}

/**
 * @param {{ command: string, interaction: object, provider?: object, url?: string, flags?: object }} options
 */
function createJobAudit({ command, interaction, provider, url, flags }) {
  const started = performance.now();
  const timings = {};
  const media = {};
  let stage = 'queued';
  let stageStarted = started;
  let finished = false;
  const base = {
    req: interaction.id,
    ...actorFields(interaction),
    proveedor: provider?.id,
    url,
    flags: formatFlags(flags),
  };

  function markStage(next) {
    if (stage === next) return;
    const now = performance.now();
    timings[stage] = (timings[stage] || 0) + now - stageStarted;
    stage = next;
    stageStarted = now;
  }

  function timingSummary() {
    const stages = Object.entries(timings)
      .filter(([name]) => STAGE_LABELS[name])
      .map(([name, ms]) => `${STAGE_LABELS[name]}=${seconds(ms)}`);
    return [...stages, `total=${seconds(stageStarted - started)}`].join(' ');
  }

  function mediaFields() {
    return {
      origen: media.sourceUrl && media.sourceUrl !== url ? media.sourceUrl : undefined,
      duracion: mediaDuration(media.durationSeconds),
      fuente: describeStream(media.source, media.durationSeconds),
      salida: describeStream(media.output, media.durationSeconds),
      ratio: compressionRatio(media),
      codificacion: describeEncode(media.encode),
      seleccion: media.formatSort,
      ruta: media.route,
      entrega: DELIVERY_LABELS[media.delivery] || media.delivery,
    };
  }

  function close(level, event, extra) {
    if (finished) return;
    finished = true;
    markStage('finished');
    emitAudit(level, `${command}.${event}`, {
      ...base,
      ...mediaFields(),
      tiempos: timingSummary(),
      ...extra,
    });
  }

  return {
    media,
    markStage,
    get stage() {
      return stage;
    },
    /** Add facts learned after creation (e.g. the carousel item the user picked). */
    annotate(fields) {
      Object.assign(base, fields);
    },
    received(extra = {}) {
      emitAudit('INFO', `${command}.recibido`, { ...base, ...extra });
    },
    queued(position) {
      emitAudit('INFO', `${command}.en_cola`, { req: base.req, usuario: base.usuario, posicion: position });
    },
    succeed(event, extra = {}) {
      close('INFO', event, { estado: 'ok', ...extra });
    },
    /** Rejections before any work (invalid input, timeouts waiting for the user). */
    reject(reason, message) {
      close('WARN', 'rechazado', { estado: 'rechazado', motivo: reason, mensaje: message });
    },
    fail(event, err, userMessage) {
      const failedStage = STAGE_LABELS[stage] || stage;
      close('ERROR', event, {
        estado: 'error',
        etapa: failedStage,
        error_codigo: err?.code || err?.exitCode,
        error: userMessage || err?.message,
      });
      write('ERROR', `[${command}] ${event} etapa=${failedStage} detalle: ${errorDetail(err)}`);
    },
  };
}

/** Single audit line for an interaction that never becomes a job (denied, offline). */
function auditInteraction(level, event, interaction, extra = {}) {
  emitAudit(level, event, {
    req: interaction.id,
    ...actorFields(interaction),
    comando: interaction.commandName,
    ...extra,
  });
}

module.exports = {
  actorFields,
  auditInteraction,
  createJobAudit,
  describeEncode,
  describeStream,
  emitAudit,
  errorDetail,
  formatFields,
  formatFlags,
  mediaDuration,
  redactSignedUrls,
};
