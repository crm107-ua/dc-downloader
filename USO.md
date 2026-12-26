# DC Downloader — Uso rápido

Guía corta para Discord. Detalle técnico: [`README.md`](README.md) → [`docs/`](docs/).

## Comandos

```
/video url:<enlace> [descripcion] [spoiler] [programar:HH:mm]
/programar hora:HH:mm [texto:<mensaje>] [video:<vídeo>] [imagen:<imagen o GIF>] [gif:<enlace HTTPS>]
/help
```

## Si el servidor está apagado

El bot te avisa en privado. Si lanzas `/video` o `/programar`, guarda la petición durante 24 h y la procesa sola en cuanto vuelve a encenderse. El resultado sale en el mismo canal y los avisos privados te llegan por mensaje directo. Puedes tener hasta 3 peticiones guardadas.

## Publicar más tarde

Usa una hora de 24 horas como `20:30`. El bot publica en este canal a la hora indicada. Si la hora ya pasó, se guarda para el día siguiente. Al terminar la preparación, el bot confirma el día y la hora en privado. Si el bot está apagado a esa hora, publica lo pendiente cuando vuelve a conectarse.

En `/programar`, añade al menos texto, un adjunto o un enlace en `gif`. Pega la URL HTTPS de un `.gif` o de su página en KLIPY, GIPHY o Tenor. El bot busca el enlace original del GIF. Si la página no lo ofrece, pega el enlace directo al archivo.

Al publicar, el bot envía primero la tarjeta con tu nombre y el texto. Las imágenes, los vídeos y los enlaces de GIF aparecen debajo.

`imagen` admite GIF animado, JPG, PNG y WebP dentro del límite del adjunto. El vídeo de la galería admite hasta 200 MB antes de comprimirlo en modo automático para caber en 10 MB. El bot borra el original al comprimirlo y la copia preparada cuando Discord confirma el envío.

## Descripción (opcional)

| Valor | Efecto |
|-------|--------|
| `descripcion:True` | Texto completo del post (X, Reddit, Instagram…) encima del media |
| *(omitida)* / `False` | Solo el media + card del usuario |

## Spoiler (opcional)

| Valor | Efecto |
|-------|--------|
| `spoiler:True` | Media como spoiler de Discord |
| *(omitida)* / `False` | Visible al instante |

## Spotify

- Solo **tracks** (`/track/…`), no álbumes ni playlists.
- Videoclip ≈ duración de la canción → adjunto ≤10 MB.
- Ignora previews cortos (~30 s) y lyrics / audio / visualiser.
- Sin videoclip: *No hay videoclip disponible para este track.*

## Ejemplo

```
/video url:https://www.youtube.com/watch?v=AiQAyz2n9LY programar:20:30
/programar hora:21:15 texto:Empieza el directo en 15 minutos
/programar hora:21:15 gif:https://media.giphy.com/media/ICOgUNjpvO0PC/giphy.gif texto:¡Enhorabuena!
/programar hora:21:15 gif:https://klipy.com/gifs/heart-shape-heart-sign
/video url:https://open.spotify.com/track/6PSFclnJArpyAdCKczoK07
/video url:https://x.com/…/status/… descripcion:True
/video url:https://www.reddit.com/r/…/comments/…/ spoiler:True
```

## Plataformas

- X / Twitter
- Reddit (vídeo con audio; shortlinks `/s/`)
- YouTube
- TikTok (sin marca de agua cuando la API lo permite; restringidos sin cookies). Las publicaciones de fotos llegan como imagen si tienen una foto, o como vídeo con las fotos y su música si tienen varias
- Instagram (reels, posts y **carruseles**: eliges 1, 2, 3…; restringidos sin cookies)
- Facebook (reels, `fb.watch`, videos de página)
- Spotify (solo tracks → videoclip)

## Límites

- Máximo **30 minutos** de duración
- **≤ 5 min** → adjunto Discord comprimido (&lt;10 MB)
- **> 5 min** → Cloudflare R2 en alta calidad + enlace (si R2 está activo)
- Si un vídeo corto supera el límite con sus dimensiones originales, puede entregarse por R2. Spotify usa siempre adjunto.
- En YouTube y Spotify, la resolución depende de la duración: cuanto más largo es el vídeo, menor es la resolución que cabe en 10 MB (por ejemplo, 1080p hasta ~30 s y 360p en torno a 3–4 min).
- Si un vídeo es demasiado pesado para comprimirlo a tiempo, el bot lo indica en unos segundos y atiende el siguiente de la cola.
- Spotify → siempre adjunto ≤10 MB
- Temp del VPS: se limpia por job + residuos antiguos
- R2: borrado FIFO al acercarse a **~9 GB**

## Notas

- Barra de progreso mientras descarga y comprime
- La compresión automática conserva la resolución, la orientación y la proporción de la fuente.
- Al terminar: card del usuario (avatar + nombre) + media
- Con `ver_juntos:True`, bajo el vídeo aparece **🍿 Ver juntos**: una sala web donde todos lo ven sincronizado, con chat y reacciones. Pon tu nombre y entra. Si alguien pausa o salta, cambia para todos. El botón muestra cuántas personas hay dentro («🍿 Ver juntos · 3 viendo»). En el móvil, toca la cabecera del chat (o empieza a escribir) para ampliarlo. La sala dura 24 h
- Con `descripcion`, el texto del post va en esa card
- Los enlaces de radio de YouTube descargan el vídeo indicado en `v`. Si falla una ruta de descarga, el bot prueba otras automáticamente.
- Si algo falla por un motivo imprevisto, el bot te explica en una o dos frases qué ha pasado y qué puedes hacer.
- Más detalle de opciones: [`docs/commands.md`](docs/commands.md)

by Wanikoko
