# Comandos Discord

| Comando | Descripción |
|---------|-------------|
| `/video url:<enlace> [descripcion] [spoiler] [programar:HH:mm]` | Prepara un vídeo para enviarlo al momento o a la hora indicada |
| `/programar hora:HH:mm [texto] [video] [imagen] [buscar_gif] [gif]` | Programa una publicación o abre el selector de GIF si solo introduces la hora |
| `/help` | Ayuda ephemeral |

Si Discord muestra opciones viejas: reinicia el bot o `npm run register`.

---

## Envío programado

Introduce la hora en formato **HH:mm** (24 horas). El bot programa una sola publicación para la próxima aparición de esa hora en **Europe/Madrid**, con los cambios de hora de verano e invierno. La confirmación privada indica la fecha y hora exactas. Si el contenido tarda más en prepararse o el bot está apagado, lo publica en cuanto el archivo esté listo y vuelva a estar conectado.

`/programar` admite texto de hasta 4096 caracteres, un vídeo, una imagen de galería y un GIF. La publicación necesita al menos uno de esos elementos. Se envían juntos con la tarjeta de autor.

Si solo indicas `hora`, se abre el selector de GIF en privado. También puedes iniciar la búsqueda desde `buscar_gif` y añadir texto, vídeo o imagen. El selector muestra vistas previas y permite buscar por palabra o pasar de página antes de escoger en el menú. El catálogo de reacciones usa [Animated Noto Emoji de Google](https://googlefonts.github.io/noto-emoji-files/?view=docs), con licencia [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

Si ya tienes una URL de KLIPY, GIPHY o Tenor, puedes usar la opción `gif`. Discord genera la vista previa de ese enlace.

El vídeo MP4, MOV, WebM, MKV o AVI puede pesar hasta `MAX_UPLOAD_VIDEO_MB` (200 MB por defecto) antes de comprimirlo. Discord aplica su propio límite al recibir el archivo. El bot comprime el vídeo con `auto` y limita cada adjunto a 10 MB o al límite configurado o del canal, si es menor. Las imágenes JPG, PNG, GIF y WebP se envían en su formato original dentro de ese límite.

El original del vídeo se elimina al terminar la compresión. Los archivos que se van a publicar se guardan en disco hasta la confirmación de Discord y entonces se eliminan.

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
