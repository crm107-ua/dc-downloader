const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { compressToLimit, probeDuration } = require('./compressor');
const { scheduleTempCleanup } = require('./tempCleanup');

const MIB = 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.jpg', '.png', '.gif', '.webp']);
const DISCORD_ATTACHMENT_ORIGINS = new Set(['https://cdn.discordapp.com', 'https://media.discordapp.net']);

function attachmentLimit(config, sizeLimit) {
  return Math.min(config.maxFileSizeBytes, 10 * MIB, sizeLimit || Infinity);
}

function validateUploadSize(attachment, config, kind, sizeLimit) {
  if (!Number.isSafeInteger(attachment.size) || attachment.size < 1) {
    throw new Error('El adjunto de Discord no tiene un tamaño válido.');
  }
  const limit = kind === 'video' ? config.maxUploadVideoBytes : attachmentLimit(config, sizeLimit);
  if (attachment.size > limit) {
    const mb = (limit / MIB).toLocaleString('es-ES', { maximumFractionDigits: 2 });
    const subject = kind === 'video' ? 'El vídeo original' : 'La imagen o el GIF';
    throw new Error(`${subject} supera el límite de ${mb} MB.`);
  }
}

async function mediaFormat(file) {
  const header = Buffer.alloc(16);
  const handle = await fs.open(file, 'r');
  try { await handle.read(header); } finally { await handle.close(); }
  const first = header.toString('ascii', 0, 4);
  const second = header.toString('ascii', 4, 8);
  const third = header.toString('ascii', 8, 12);
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (header.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return '.jpg';
  if (['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6))) return '.gif';
  if (first === 'RIFF' && third === 'WEBP') return '.webp';
  if (first === 'RIFF' && third === 'AVI ') return '.avi';
  if (header.readUInt32BE(0) === 0x1a45dfa3) return '.mkv';
  if ((second === 'ftyp' && !/^(?:avi[fs]|mif1|msf1|hei[cxms]|hevc)$/.test(third)) ||
      ['moov', 'mdat', 'wide'].includes(second)) return '.mov';
  throw new Error('Adjunta un vídeo MP4, MOV, WebM, MKV o AVI, o una imagen JPG, PNG, GIF o WebP.');
}

async function fetchAttachment(attachment, output, { kind, traceId }) {
  const url = URL.canParse(attachment.url) ? new URL(attachment.url) : null;
  if (!url || !DISCORD_ATTACHMENT_ORIGINS.has(url.origin) || url.username || url.password ||
      !/^\/(?:attachments|ephemeral-attachments)\//.test(url.pathname)) {
    console.warn(`[upload] request=${traceId} kind=${kind} reason=invalid_discord_attachment_url`);
    throw new Error('El adjunto de Discord no es válido.');
  }
  let bytes = 0;
  const count = new Transform({
    transform(chunk, _, callback) {
      bytes += chunk.length;
      if (bytes > attachment.size) return callback(new Error('Tamaño inesperado del adjunto.'));
      callback(null, chunk);
    },
  });
  let response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120000) });
    if (!response.ok || !response.body) throw new Error('Descarga del adjunto fallida.');
    await pipeline(Readable.fromWeb(response.body), count, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
    if (bytes !== attachment.size) throw new Error('Descarga del adjunto incompleta.');
  } catch (err) {
    const reason = err.cause?.code || err.code || err.name;
    console.warn(`[upload] request=${traceId} kind=${kind} status=${response?.status ?? '-'} reason=${reason}`);
    throw new Error('No se pudo guardar el adjunto de Discord. Vuelve a adjuntarlo e inténtalo de nuevo.');
  }
}

async function prepareUploadedMedia(attachment, config, { kind, sizeLimit, traceId, onProgress, report }) {
  validateUploadSize(attachment, config, kind, sizeLimit);
  await fs.mkdir(config.tempDir, { recursive: true });
  scheduleTempCleanup(config);
  const jobDir = await fs.mkdtemp(path.join(config.tempDir, 'upload-'));
  const cleanup = () => fs.rm(jobDir, { recursive: true, force: true }).catch((err) => {
    console.warn(`[upload] cleanup reason=${err.code || err.name}`);
  });
  try {
    const source = path.join(jobDir, 'source');
    await onProgress(5, 'download');
    await fetchAttachment(attachment, source, { kind, traceId });
    const ext = await mediaFormat(source);
    const image = IMAGE_EXTENSIONS.has(ext);
    if (kind === 'video' && image) throw new Error('Usa el campo imagen para subir una imagen o un GIF.');
    if (kind === 'image' && !image) throw new Error('Usa el campo video para subir un vídeo.');
    const input = source + ext;
    await fs.rename(source, input);
    if (image) return { filePath: input, delivery: 'attachment', cleanup };

    await onProgress(20, 'metadata');
    const duration = await probeDuration(input).catch(() => {
      throw new Error('El archivo adjunto no contiene un vídeo válido.');
    });
    if (duration > config.maxDurationSeconds) {
      throw new Error(`El vídeo supera la duración máxima de ${config.maxDurationSeconds} segundos.`);
    }
    await onProgress(30, 'compress');
    const compressed = await compressToLimit(
      input, path.join(jobDir, 'attachment.mp4'), attachmentLimit(config, sizeLimit),
      (percent) => onProgress(30 + percent * 0.65, 'compress'),
      { qualityMode: 'auto', traceId, report }
    );
    if (report) report.delivery = 'attachment';
    await fs.rm(input);
    return { filePath: compressed.outputPath, delivery: 'attachment', cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

module.exports = { prepareUploadedMedia, validateUploadSize };
