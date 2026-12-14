# Comandos Discord

| Comando | Descripción |
|---------|-------------|
| `/video url:<enlace> [descripcion] [spoiler] [programar:HH:mm]` | Prepara un vídeo para enviarlo al momento o a la hora indicada |
| `/programar hora:HH:mm texto:<mensaje> [archivo]` | Programa un texto con una imagen o un vídeo opcional |
| `/help` | Ayuda ephemeral |

Si Discord muestra opciones viejas: reinicia el bot o `npm run register`.

---

## Envío programado

Introduce la hora en formato **HH:mm** (24 horas). El bot programa una sola publicación para la próxima aparición de esa hora en **Europe/Madrid**, con los cambios de hora de verano e invierno. La confirmación privada indica la fecha y hora exactas. Si el contenido tarda más en prepararse o el bot está apagado, lo publica en cuanto el archivo esté listo y vuelva a estar conectado.

`/programar` requiere texto de hasta 4096 caracteres y permite una imagen o un vídeo. Acepta imágenes JPG, PNG, GIF y WebP que quepan en el límite del canal. Los vídeos MP4, MOV, WebM, MKV y AVI se preparan en el mismo compresor que `/video` con un tope de 10 MB o el límite del canal, el que sea menor. Ambos comandos usan compresión `auto`.

---

## `/video` — descripcion

| Valor | Comportamiento |
|-------|----------------|
| `True` | Texto completo del post en la card (X / Reddit / Instagram, etc.) |
| `False` / omitida | Solo card del usuario + media |

Fuente: `provider.resolveCaption` o metadatos yt-dlp. Se preservan saltos de línea; no se envuelve en `*cursiva*`.

---

## `/video` — spoiler

| Valor | Comportamiento |
|-------|----------------|
| `True` | Media como spoiler Discord (`setSpoiler(true)` → `SPOILER_…`; R2: `\|\|url\|\|`) |
| `False` / omitida | Visible al instante |

---

## Spotify

- Solo **tracks** (`open.spotify.com/track/…`, también `/intl-xx/track/`).
- Flujo: videoclip ≈ duración de la canción (Spotify completo si no es preview → YouTube MV / `Artista - Título`) → adjunto ≤10 MB.
- Ignora smart-previews ~30 s y resultados lyrics / audio / visualiser.
- Sin videoclip válido: *No hay videoclip disponible para este track.*

---

## Instagram carrusel

Si el post tiene varios ítems, el bot muestra un Select Menu (1…N, vídeo o foto). El job usa el índice elegido (`playlistItem` / `mediaKind`).

---

## Límites visibles al usuario

- Duración máx. global: `MAX_DURATION_SECONDS` (defecto 30 min).
- ≤5 min → adjunto comprimido ≤10 MB.
- >5 min → R2 HQ (si está activo) + enlace en Discord.
- Spotify → siempre adjunto ≤10 MB.

Guía corta: [`../USO.md`](../USO.md).
