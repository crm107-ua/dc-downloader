# Proveedores

Todo lo específico de una plataforma vive en `src/providers/<id>.js`.  
Registro único: array `PROVIDERS` en [`src/providers/index.js`](../src/providers/index.js).  
Contrato documentado en [`src/providers/contract.js`](../src/providers/contract.js).

---

## Contrato

| Campo | Obligatorio | Descripción |
|-------|-------------|-------------|
| `id` / `label` | Sí | Clave interna y nombre visible |
| `hosts` y/o `matches(host)` | Sí | Matching de hostname |
| `formatSelector()` | Sí | String para `yt-dlp -f` |
| `formatSort(budget)` | No | String para `yt-dlp -S` (defecto `res,vcodec:avc,acodec:m4a`). `budget = { durationSeconds, targetBytes, hostedDelivery }` describe lo que admite la entrega, para elegir una variante que el servidor pueda comprimir a tiempo. |
| `extraArgs(opts)` | Sí | Flags extra yt-dlp (`playlistItem`, `mediaKind`, …) |
| `ytdlpRecovery` | No | Perfiles ordenados de yt-dlp (array o `profiles(config)`), errores recuperables y requisitos de duración/audio. Con `reuseMetadata`, la descarga del primer intento usa la extracción de metadatos guardada (`--load-info-json`) en vez de extraer otra vez. |
| `normalizeUrl(url)` | No | Limpia tracking / canonicaliza |
| `analyzeMeta(meta)` | No | p. ej. watermark TikTok |
| `listMediaChoices(url, ctx)` | No | Carruseles → items `{ index, kind, label }` |
| `resolveSource(url, ctx)` | No | Reescribe URL (Spotify → YouTube MV) |
| `resolveCaption(url, meta)` | No | Texto completo para `/video descripcion` |
| `fetchFallbackMedia(url, ctx)` | No | CDN / índice público si yt-dlp falla. Si la fuente separa las pistas, devuelve el vídeo en `directUrl` y el audio en `audioUrl`. Una foto se devuelve como `directUrl` con `mediaKind: 'image'`. Una publicación con varias fotos devuelve `images: string[]` (y `audioUrl` opcional): el pipeline genera un MP4 de 3 s por foto con ese audio (`renderSlideshow`). `ctx.sourceBudget` lleva el mismo presupuesto que `formatSort`. |

Helpers de resolución: `resolveProviderByUrl`, `resolveProviderByHost`, `supportedLabels*`.

**Regla:** si algo solo aplica a un sitio, va al módulo del provider — no a `downloader.js` / `compressor.js` / comandos.

---

## Plataformas

| Plataforma | Hosts / URLs | Fuente | Notas |
|------------|--------------|--------|-------|
| **X / Twitter** | `x.com`, `twitter.com` | Mayor resolución disponible con vídeo y audio | Caption vía fxtwitter; cookies opcionales |
| **Reddit** | `reddit.com`, `old.reddit.com`, `redd.it` (posts y `/s/`) | Preferir **DASH/HLS** (vídeo+audio); CMAF suele ser **solo vídeo** | `fetchFallbackMedia` si JSON anti-bot / 403 `i.redd.it`; no pedir cookies al usuario |
| **YouTube** | `youtube.com`, `youtu.be`, `youtube-nocookie.com` | Lado corto máximo según el bitrate que permite la entrega, con H.264 y ≤30 fps preferidos. Adjunto: ≥2600 kbps → 1080, ≥1200 → 720, ≥560 → 480, ≥300 → 360, ≥160 → 240. R2: ≥4500 → 1080, ≥2500 → 720, si no 480 | Una sola extracción por vídeo: la descarga reutiliza los metadatos. Rutas: clientes predeterminados de yt-dlp (`tv_samsung`, `visionos`) → formatos comprobados → `tv_downgraded` + `android_vr` → cuenta opcional (`YOUTUBE_COOKIES_FILE`) → Innertube directo y fuentes públicas. El fallback aplica el mismo tope y, a igual resolución, prefiere vídeo con audio integrado. Spotify hereda esta selección al resolver a YouTube. |
| **TikTok** | `tiktok.com`, `vm.`, `vt.` | Prefer `play_addr` / h264; evita watermark `download` | `--impersonate chrome`; fallback CDN sin cookies. Publicaciones de fotos (`/photo/`, yt-dlp no las soporta): una foto → imagen; varias → MP4 con las fotos y la música |
| **Instagram** | `instagram.com`, `instagr.am` | Progressive `3/2/1` H.264 (no DASH VP9) | Carruseles → Select Menu; rate-limit / Restricted / login → soft-fail carrusel + `fetchFallbackMedia` (downloadgram/instasave, reintentos) |
| **Facebook** | `facebook.com`, `fb.watch` | `hd/sd` progressive | `normalizeUrl` unifica reel/watch |
| **Spotify** | `open.spotify.com/track/…` | Videoclip ≈ duración del track | Rechaza previews ~30 s, lyrics/audio/visualiser; siempre adjunto ≤10 MB |

---

## Añadir un proveedor

1. Crear `src/providers/<id>.js` (partir de `youtube.js` o `tiktok.js`).
2. Registrarlo en `PROVIDERS` en `src/providers/index.js`.
3. (Opcional) URL de prueba en `scripts/test-download.js`.
4. Reiniciar el bot / `pm2 restart dc-downloader`.

No hace falta tocar downloader, compressor ni Discord.

---

## Pitfalls conocidos (por sitio)

| Caso | Dónde | Qué no hacer |
|------|-------|--------------|
| Reddit mudo | Preferir DASH antes que CMAF | Preferir CMAF “porque es un solo MP4” |
| YouTube 403 / bot-check | `youtube.js` y su configuración `ytdlpRecovery` (rutas anónimas y cuenta opcional del servidor) | Pedir `COOKIES_FILE` al usuario de Discord; usar la cuenta en todas las peticiones; extraer dos veces el mismo vídeo |
| YouTube 4K / AV1 agota el tiempo de FFmpeg | `youtube.js` → `formatSort` / `sourceResolutionCap` | Bajar siempre `res` máxima y recodificar 4K en el VPS para un adjunto de 10 MB |
| Spotify preview corto | `spotify.js` `resolveSource` duración ≥55% track | Aceptar `smart-preview-clips` ~30 s |
| IG freeze (audio sí) | Format progressive + no `-c copy` VP9 | Mezclar DASH VP9 con stream copy |
| IG rate-limit / Restricted | Skip carrusel en `/reel/`·`/tv/`; soft-fail en `/p/`; `fetchFallbackMedia` multi-API | Abortar `/video` en “No se pudo preparar el carrusel”; sondear carrusel en reels |
| Caption con `*cursiva*` | `cleanPostCaption` / `resolveCaption` | Envolver todo en itálicas (Discord corta en `\n`) |
| Spoiler | `attachment.setSpoiler(true)` | `{ spoiler: true }` en el constructor (discord.js lo ignora) |

---

## Ver también

- [Arquitectura](architecture.md)
- [Comandos](commands.md)
- [`../AGENTS.md`](../AGENTS.md) — tabla “dónde tocar cada cosa”
