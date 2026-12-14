const CDN = 'https://fonts.gstatic.com/s/e/notoemoji/17.0';
const CREDIT = 'Animated Noto Emoji de Google · CC BY 4.0';

// Code points from the Animated Noto Emoji collection. Keywords support Spanish and English.
const GIFS = [
  ['1f44b', 'Saludo', 'hola adios despedida hello hi bye wave'],
  ['1f44f', 'Aplausos', 'aplauso aplaudir bravo felicidades clap applause'],
  ['1f389', 'Confeti', 'fiesta celebracion felicidades enhorabuena party celebration confetti'],
  ['1f602', 'Risa con lágrimas', 'reir risas jajaja humor lol laugh funny'],
  ['1f44d', 'Pulgar arriba', 'bien aprobado genial vale guay ok like yes thumbs up'],
  ['2764', 'Corazón', 'corazon amor rojo gracias carino love red heart'],
  ['1f64f', 'Gracias', 'agradecer por favor rezar manos thanks please pray'],
  ['1f973', 'Fiesta', 'fiesta celebrar cumple felicidades party celebration birthday'],
  ['1f923', 'Ataque de risa', 'reir risas jajaja humor lol laugh funny rofl'],
  ['1f609', 'Guiño', 'guinar complicidad wink'],
  ['1f60d', 'Enamorado', 'amor corazon corazones love heart eyes'],
  ['1f63b', 'Gato enamorado', 'gato gatito mascota cat kitten pet love heart eyes'],
  ['1f639', 'Gato riéndose', 'gato gatito risa animal cat kitten laugh funny'],
  ['1f63f', 'Gato triste', 'gato gatito llora llorar lagrima animal cat kitten sad cry'],
  ['1f640', 'Gato sorprendido', 'gato gatito sorpresa susto animal cat kitten shocked'],
  ['1f914', 'Pensando', 'pensar duda idea mmm think thinking'],
  ['1f62e', 'Sorpresa', 'sorprendido wow asombro sorprendente surprised wow'],
  ['1f92f', 'Impresionado', 'sorpresa wow explota cabeza mind blown shocked'],
  ['1f60e', 'Gafas de sol', 'guay mola cool sun sunglasses'],
  ['1f525', 'Fuego', 'llama genial hot fire flame'],
  ['2728', 'Destellos', 'brillo estrellas magia chispas glitter sparkles'],
  ['1f382', 'Tarta de cumpleaños', 'cumple cumpleanos felicidades pastel velas birthday cake'],
  ['1f917', 'Abrazo', 'abrazar hola apoyo carino hug hugs'],
  ['1f970', 'Cariño', 'corazones amor carino me encanta love heart'],
  ['1f618', 'Beso', 'besos amor despedida kiss kisses'],
  ['1f44c', 'Perfecto', 'bien genial vale ok perfect'],
  ['1f44e', 'Pulgar abajo', 'mal desacuerdo no dislike thumbs down'],
  ['1f62d', 'Llorando', 'llorar tristeza triste lagrimas cry crying sad'],
  ['1f621', 'Enfado', 'enfadado enojado rabia cabreo angry mad rage'],
  ['1f634', 'Durmiendo', 'dormir sueno buenas noches sleep sleeping tired'],
  ['1f92b', 'Silencio', 'calla secreto shh hush quiet'],
  ['1f47b', 'Fantasma', 'halloween susto miedo ghost spooky'],
  ['1f916', 'Robot', 'bot maquina robot'],
  ['1f98a', 'Zorro', 'animal zorrito fox'],
  ['1f41d', 'Abeja', 'animal insecto miel bee honey'],
];

function words(value) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z0-9]+/g) || [];
}

const entries = GIFS.map(([id, label, keywords]) => ({ id, label, keywords: words(`${label} ${keywords}`) }));
const ids = new Set(entries.map(({ id }) => id));

function gifImageUrl(id) {
  return ids.has(id) ? `${CDN}/${id}/512.gif` : null;
}

function searchGifs(query = '') {
  const terms = words(query);
  if (query.trim() && !terms.length) return [];
  return entries.filter(({ keywords }) => terms.every((term) => keywords.some((word) => word.startsWith(term))));
}

module.exports = { gifImageUrl, searchGifs, CREDIT };
