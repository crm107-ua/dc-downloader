/**
 * User-facing yt-dlp / download errors (no cookie setup instructions, no Python noise).
 */

// Codes and messages the bot writes for the user on purpose. Anything else that reaches
// the generic fallback is an uncontrolled failure and gets an AI explanation.
const USER_FACING_CODES = new Set(['MAX_DURATION', 'ENCODE_TOO_SLOW', 'ATTACHMENT_TOO_LARGE']);
const USER_FACING = [
  /^El video dura \d+s y el máximo permitido/i,
  /^La imagen pesa .+ y el máximo es/i,
  /^El directo sigue en emisión/i,
  /no tiene una duración verificable antes de descargar/i,
  /^Este post de Reddit (no tiene vídeo|solo enlaza)/i,
  /^URL de Spotify inválida/i,
  /^Añade texto, un adjunto o un enlace de GIF/i,
  /^En `gif`, pega un enlace/i,
  /^No pude obtener el GIF original/i,
];

function classifyDownloadError(raw, code) {
  const original = String(raw || '').trim();
  const result = describeDownloadError(original || 'Error desconocido al descargar.');
  if (USER_FACING_CODES.has(code) || USER_FACING.some((re) => re.test(original))) result.known = true;
  return result;
}

function formatDownloadError(raw) {
  return describeDownloadError(String(raw || 'Error desconocido al descargar.').trim()).message;
}

function describeDownloadError(original) {
  const known = (message) => ({ message, known: true });

  if (/^YouTube no ofreció una descarga utilizable/i.test(original)) return known(original);

  // Match known cases on the raw string first (cookie boilerplate shares the same line).
  if (/Sign in to confirm your age|may be inappropriate for some users/i.test(original)) {
    return known('YouTube bloquea este vídeo por edad. Se intentó fuente alternativa automáticamente; si falló, el vídeo no tiene CDN/público disponible.');
  }
  if (/Sign in to confirm you.?re not a bot|confirm you.?re not a bot/i.test(original)) {
    return known('YouTube solicitó una verificación al servidor. Prueba más tarde.');
  }
  if (/no hay fuente alternativa pública|bloquea este vídeo \(bot\/edad\)/i.test(original)) {
    return known('YouTube bloquea este vídeo (bot/edad) y no hay fuente alternativa pública desde este servidor.');
  }
  if (/comfortable for some audiences|Log in for access/i.test(original)) {
    return known('TikTok no permite descargar este vídeo (contenido restringido o privado).');
  }
  if (/Restricted Video|isn't available to everyone|can't be seen by certain audiences/i.test(original)) {
    return known('Instagram bloqueó el acceso anónimo a este post; se intentó fuente alternativa automáticamente.');
  }
  if (/rate-?limit|redirected to the login page|exceeded the rate-limit/i.test(original)) {
    return known('Instagram limitó temporalmente el acceso anónimo; se intentó fuente alternativa automáticamente.');
  }
  if (/instagram:user|Unable to extract data/i.test(original)) {
    return known('Ese enlace de Instagram no es un reel, post o carrusel. Pega el enlace del vídeo o la foto concreta.');
  }

  const msg = cleanDownloadError(original);

  if (/Descarga directa falló \(HTTP 403\)|unable to download video data:\s*HTTP Error 403|YouTube bloqueó la descarga del stream \(403\)/i.test(original)) {
    return known('YouTube bloqueó temporalmente la descarga (403). Espera un momento y vuelve a intentarlo.');
  }
  if (/HTTP Error 403:\s*Blocked|Unable to download webpage: HTTP Error 403/i.test(msg)) {
    return known('El servidor de media bloqueó la descarga (403). Prueba de nuevo o con otro enlace.');
  }
  if (/authentication is required|login required|Log into an account/i.test(msg)) {
    return known('El enlace no se pudo descargar (privado o no disponible).');
  }
  if (/Plataforma no soportada/i.test(msg)) return known(msg);
  if (/Solo tracks de Spotify/i.test(msg)) return known(msg);
  if (/No hay videoclip disponible para este track/i.test(original) || /No hay videoclip disponible/i.test(msg)) {
    return known('No hay videoclip disponible para este track.');
  }

  const first = msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || msg;
  return { message: first.slice(0, 500) || 'Error desconocido al descargar.', known: false };
}

/** Strips yt-dlp boilerplate (cookie hints, issue links, Python warnings) from a raw error. */
function cleanDownloadError(original) {
  let msg = original;
  if (msg.startsWith('yt-dlp exited with code')) {
    const idx = msg.indexOf(':');
    msg = idx >= 0 ? msg.slice(idx + 1).trim() : msg;
  }

  return msg
    .split(/\r?\n/)
    .map((line) => {
      let t = line.trim();
      if (!t) return '';
      if (/^Deprecated Feature:/i.test(t)) return '';
      if (/Please update to Python/i.test(t)) return '';
      if (/^Use --cookies-from-browser/i.test(t)) return '';
      if (/^Use --cookies for the authentication/i.test(t)) return '';
      if (/^See\s+https:\/\/github.com\/yt-dlp/i.test(t)) return '';
      if (/^Confirm you are on the latest version/i.test(t)) return '';
      if (/^filling out the appropriate issue template/i.test(t)) return '';

      t = t.replace(/;?\s*please report this issue on\s+https?:\/\/\S+/i, '');
      t = t.replace(/,?\s*filling out the appropriate issue template\.?/i, '');
      t = t.replace(/Confirm you are on the latest version using\s+yt-dlp -U\.?/i, '');
      t = t.replace(/\s*Use --cookies-from-browser or --cookies for the authentication\.?/gi, '');
      t = t.replace(/\s*See\s+https:\/\/github\.com\/yt-dlp\/\S+/gi, '');
      t = t.replace(/https?:\/\/github\.com\/yt-dlp\/\S+/gi, '');
      t = t.replace(/^ERROR:\s*/i, '');
      t = t.replace(/^\[instagram:user\]\s*[^:]+:\s*/i, 'instagram:user: ');
      t = t.replace(/^\[Instagram\]\s*[^:]+:\s*/i, '');
      t = t.replace(/^\[([^\]]+)\]\s*/i, '');
      return t.replace(/\s{2,}/g, ' ').trim();
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

module.exports = {
  classifyDownloadError,
  formatDownloadError,
};
