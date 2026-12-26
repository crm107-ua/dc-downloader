# Comandos Discord

| Comando | Descripción |
|---------|-------------|
| `/video url:<enlace> [descripcion] [spoiler] [ver_juntos] [programar:HH:mm]` | Prepara un vídeo para enviarlo al momento o a la hora indicada |
| `/programar hora:HH:mm [texto] [video] [imagen] [gif]` | Programa una publicación con texto, adjuntos o un enlace de GIF |
| `/help` | Ayuda ephemeral |

Si Discord muestra opciones viejas: reinicia el bot o `npm run register`.

---

## Envío programado

Introduce la hora en formato **HH:mm** (24 horas). Si la hora de hoy ya pasó, el bot programa una sola publicación para el día siguiente. La confirmación privada indica la fecha y hora exactas. Si el contenido tarda más en prepararse o el bot está apagado, lo publica en cuanto el archivo esté listo y vuelva a estar conectado.

`/programar` admite texto de hasta 4096 caracteres, un vídeo, una imagen de galería y un GIF. La publicación necesita al menos uno de esos elementos. La tarjeta de autor contiene el texto y se envía primero. Los adjuntos y el enlace se publican en el mensaje siguiente.

La opción `gif` admite enlaces HTTPS directos a archivos `.gif` y páginas de GIF de KLIPY, GIPHY o Tenor. Al programar una página, el bot busca la URL directa del GIF original. Cuando publica, envía ese enlace después de la tarjeta de autor para que Discord pueda mostrar el GIF.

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

## `/video` — ver_juntos

| Valor | Comportamiento |
|-------|----------------|
| `True` | Añade el botón **🍿 Ver juntos**: una sala web sincronizada con chat y reacciones. El botón muestra cuántas personas hay dentro ([Ver juntos](watch-party.md)). No aplica a los envíos con `programar` |
| `False` / omitida | Sin botón |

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
