/**
 * Provider contract (open architecture)
 *
 * Each provider module exports an object with:
 *   id             string   unique key (used in logs and filenames)
 *   label          string   human-readable name
 *   hosts          string[] exact hostnames accepted (lowercase)
 *   matches(host)  optional (host) => boolean — if omitted, hosts.includes is used
 *   formatSelector()  string for yt-dlp -f
 *   formatSort(budget) optional string for yt-dlp -S (default 'res,vcodec:avc,acodec:m4a').
 *                     budget = { durationSeconds, targetBytes, hostedDelivery }: what the delivery
 *                     can carry, so the provider can pick a source rendition the server can encode.
 *   extraArgs(opts)   string[] extra yt-dlp CLI args; opts may include playlistItem/mediaKind
 *   ytdlpRecovery     optional yt-dlp profiles in retry order and a shouldRetry(error) predicate.
 *                     Each profile may add args to metadata and download, and downloadArgs/format just to download.
 *                     Can require a known duration before download and audio in the finished source.
 *   analyzeMeta(meta) optional — returns { hadWatermarkOnly?: boolean, ... }
 *   normalizeUrl(url) optional — clean tracking params / canonicalize path
 *   listMediaChoices(url, ctx) optional async — detect carousels / multi-item posts
 *                     returns { isCarousel, title?, items: [{ index, id, kind, label }] }
 *   fetchFallbackMedia(url, ctx) optional async — direct CDN URL when yt-dlp cannot access the post
 *                     returns { directUrl, title, audioUrl?, id?, durationSeconds?, hadWatermarkOnly? }
 *                     If audioUrl is set, directUrl is the video track and both share requestHeaders.
 *                     ctx includes skipUrls, attemptedSources, an optional lookup signal and
 *                     sourceBudget (same shape as the formatSort budget).
 *   resolveSource(url, ctx) optional async — rewrite URL before metadata/download
 *                     (e.g. Spotify track → YouTube music video). ctx includes { run }.
 *                     returns { sourceUrl, title?, forceAttachment?, downloadMode?, formatProviderId? }
 *   resolveCaption(url, meta) optional async — full post text for /video descripcion
 *                     (e.g. X via fxtwitter so newlines aren't flattened / titles aren't "...").
 *
 * Register new providers in ./index.js only. Do not hardcode platforms in the pipeline.
 */

function matchesHost(provider, hostname) {
  const host = String(hostname || '').toLowerCase();
  if (typeof provider.matches === 'function') {
    return provider.matches(host);
  }
  return (provider.hosts || []).includes(host);
}

module.exports = {
  matchesHost,
};
