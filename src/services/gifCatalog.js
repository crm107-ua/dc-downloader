const CDN = 'https://fonts.gstatic.com/s/e/notoemoji/17.0';
const CREDIT = 'Animated Noto Emoji de Google · CC BY 4.0';

// Keep rendering GIFs selected before /programar switched to links.
const ids = new Set([
  '1f44b', '1f44f', '1f389', '1f602', '1f44d', '2764', '1f64f',
  '1f973', '1f923', '1f609', '1f60d', '1f63b', '1f639', '1f63f',
  '1f640', '1f914', '1f62e', '1f92f', '1f60e', '1f525', '2728',
  '1f382', '1f917', '1f970', '1f618', '1f44c', '1f44e', '1f62d',
  '1f621', '1f634', '1f92b', '1f47b', '1f916', '1f98a', '1f41d',
]);

function gifImageUrl(id) {
  return ids.has(id) ? `${CDN}/${id}/512.gif` : null;
}

module.exports = { gifImageUrl, CREDIT };
