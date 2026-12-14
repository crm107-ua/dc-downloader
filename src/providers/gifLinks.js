const KLIPY_PAGE = {
  hosts: ['klipy.com', 'www.klipy.com'], path: /^\/gifs\/([\w-]+)\/?$/, media: /^static[12]?\.klipy\.com$/,
};

const PAGE_TYPES = [
  KLIPY_PAGE,
  {
    hosts: ['giphy.com', 'www.giphy.com', 'gph.is'],
    path: /^\/(?:(?:gifs|stickers|embed)\/[\w-]+|[\w-]+)\/?$/,
    media: /^media\d*\.giphy\.com$/,
  },
  { hosts: ['tenor.com', 'www.tenor.com'], path: /^\/(?:[a-z-]+\/)?view\/[\w-]+\/?$/i, media: /^media\d*\.tenor\.com$/ },
];

const IMAGE_TAGS = ['og:image:secure_url', 'og:image:url', 'og:image', 'twitter:image'];
const MAX_HEAD_BYTES = 512 * 1024;

function httpsUrl(value, base) {
  if (!value || /[\\\s<>|`]/.test(value) || !URL.canParse(value, base)) return null;
  const url = new URL(value, base);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && url.href.length <= 2000 ? url : null;
}

function mediaUrl(value, pageType, base) {
  const url = httpsUrl(value, base);
  return url && pageType.media.test(url.hostname) && /\.gif$/i.test(url.pathname) ? url.href : null;
}

async function readHead(response) {
  const decoder = new TextDecoder();
  let head = '';
  let remaining = MAX_HEAD_BYTES;
  for await (const chunk of response.body) {
    head += decoder.decode(chunk.subarray(0, remaining), { stream: true });
    const end = head.search(/<\/head\s*>/i);
    if (end !== -1) return head.slice(0, end);
    remaining -= chunk.byteLength;
    if (remaining <= 0) break;
  }
  return head + decoder.decode();
}

function findImage(head, page, pageType) {
  const images = [];
  for (const [tag] of head.matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const attrs = Object.fromEntries([...tag.matchAll(/\s(property|name|content)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
      .map(([, key, double, single]) => [key.toLowerCase(), double ?? single]));
    const key = (attrs.property || attrs.name)?.toLowerCase();
    if (!IMAGE_TAGS.includes(key) || !attrs.content) continue;
    const href = mediaUrl(attrs.content.replace(/&(?:amp|#38|#x26);/gi, '&'), pageType, page);
    if (href) images.push({ key, href });
  }
  for (const key of IMAGE_TAGS) {
    const image = images.find((entry) => entry.key === key);
    if (image) return image.href;
  }
  return null;
}

async function imageFromPage(page, pageType, signal) {
  for (let redirects = 0; redirects < 4; redirects += 1) {
    const response = await fetch(page, { redirect: 'manual', signal, headers: { accept: 'text/html' } });
    if (response.ok && response.body) return findImage(await readHead(response), page, pageType);
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400) return null;
    const next = httpsUrl(response.headers.get('location'), page);
    if (!next) return null;
    const direct = mediaUrl(next.href, pageType);
    if (direct) return direct;
    if (!pageType.hosts.includes(next.hostname) || !pageType.path.test(next.pathname)) return null;
    page = next;
  }
  return null;
}

async function gifFromKlipyApi(slug, key, pageType, signal) {
  const endpoint = new URL(`https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/items`);
  endpoint.searchParams.set('slugs', slug);
  const response = await fetch(endpoint, { redirect: 'error', signal });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const { data } = await response.json();
  const original = data?.data?.find((gif) => gif.slug === slug)?.file?.hd?.gif?.url;
  return mediaUrl(original, pageType);
}

function parseGifUrl(value) {
  const link = value?.trim().replace(/^<(https:\/\/.+)>$/i, '$1');
  if (!link) return null;

  const url = /^https:\/\//i.test(link) ? httpsUrl(link) : null;
  const platform = url && ['klipy.com', 'giphy.com', 'tenor.com', 'gph.is']
    .some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  if (!url || url.pathname === '/' || (!platform && !/\.gif$/i.test(url.pathname))) {
    throw new Error('En `gif`, pega un enlace HTTPS directo a un `.gif` o un enlace de KLIPY, GIPHY o Tenor.');
  }
  return url.href;
}

async function resolveGifLink(link, klipyApiKey) {
  const page = new URL(link);
  if (/\.gif$/i.test(page.pathname)) return link;
  const pageType = PAGE_TYPES.find(({ hosts, path }) => hosts.includes(page.hostname) && path.test(page.pathname));
  if (!pageType) return link;

  const klipySlug = pageType === KLIPY_PAGE ? pageType.path.exec(page.pathname)[1] : null;
  const signal = AbortSignal.timeout(8000);
  if (klipySlug && klipyApiKey) {
    const gif = await gifFromKlipyApi(klipySlug, klipyApiKey, pageType, signal).catch(() => null);
    if (gif) return gif;
  }
  const gif = await imageFromPage(page, pageType, signal).catch(() => null);
  if (gif) return gif;
  throw new Error('No pude obtener el GIF original de esa página. Pega el enlace directo al archivo `.gif`.');
}

module.exports = { parseGifUrl, resolveGifLink };
