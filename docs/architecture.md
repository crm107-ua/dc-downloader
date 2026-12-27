# Arquitectura

Bot Discord (Node.js CommonJS, discord.js v14) con pipeline serializado y providers aislados.

Firma: **by Wanikoko**.

---

## Diagrama

```
Usuario Discord
      │  /video url [descripcion] [spoiler] [programar]
      ▼
┌─────────────────┐
│  index.js       │  guard de guild · slash commands · BOT_OFFLINE
│                 │  (vía Worker + túnel si está activo; ver interactions.md)
└────────┬────────┘
         ▼
┌─────────────────┐
│  commands/video │  defer · carrusel IG · progreso · cola
└────────┬────────┘
         ▼
┌─────────────────┐     si hay otro job activo
│  jobQueue       │◄──── espera con UI "En cola"
└────────┬────────┘
         ▼
┌─────────────────┐     resolve por hostname
│  providers/*    │──────────────────────────┐
└────────┬────────┘                          │
         ▼                                   │
┌─────────────────┐                          │
│  downloader     │  meta → download →       │
│                 │  compress | R2 → cleanup │
└────────┬────────┘                          │
         │                                   │
    yt-dlp / FFmpeg ◄── formatSelector / extraArgs / fetchFallbackMedia
         ▼
┌─────────────────┐
│  Discord        │  card (± caption) + adjunto | URL R2 (± spoiler)
└─────────────────┘
```

---

## Capas

| Capa | Responsabilidad |
|------|-----------------|
| `src/index.js` | Cliente Discord, allowlist, `InteractionCreate`, apagado limpio |
| `worker/interactions.mjs` | Worker de Cloudflare: recibe los comandos, los reenvía al bot y, si está apagado, avisa y guarda `/video` y `/programar` |
| `src/services/interactionsServer.js` | Receptor local de lo que reenvía el Worker por el túnel |
| `src/services/pendingInteractions.js` | Peticiones guardadas con el servidor apagado: se procesan al volver (canal o DM) |
| `src/services/tunnel.js` | `cloudflared` como proceso hijo del bot |
| `src/commands/` | UX de slash commands (`/video`, `/help`) |
| `src/providers/` | Todo lo específico de cada sitio |
| `src/services/downloader.js` | Pipeline agnóstico al proveedor |
| `src/services/compressor.js` | Encode H.264/AAC bajo el tope de MB |
| `src/services/r2Storage.js` | Vídeos >5 min → URL pública + presupuesto FIFO |
| `src/services/jobQueue.js` | Un job activo; waiters FIFO |
| `src/services/tempCleanup.js` | GC local de `TEMP_DIR` (+ R2 vía storage) |
| `src/utils/progress.js` | Embed de progreso + heartbeat |
| `src/utils/logger.js` | Hora de Madrid, nivel y `req`/usuario en cada línea de consola |
| `src/utils/audit.js` | Línea `[audit]` por evento de un job (usuario, proveedor, flags, fuente, salida, tiempos, error) |
| `src/utils/bins.js` | Resolución de ffmpeg / ffprobe / yt-dlp |
| `src/utils/botAvailability.js` | Modo mantenimiento / drain al parar |
| `src/config.js` | Env, allowlist, `parseAllowedUrl` |

**Regla:** el pipeline no tiene `if (platform === …)`. La especificidad vive en el provider.

---

## Flujo runtime

1. **Invocación** — `/video` en un guild autorizado (o cualquier guild si allowlist vacía).
2. **Validación** — URL http(s) + hostname en el registry.
3. **Defer** — respuesta diferida; Instagram puede mostrar Select Menu de carrusel.
4. **Cola** — `jobQueue.enqueue`; si `position >= 1`, UI “En cola”.
5. **Metadatos** — yt-dlp (o fallback del provider) → duración ≤ `MAX_DURATION_SECONDS` **antes** de bajar (omitido en fotos). Con `ytdlpRecovery.reuseMetadata`, yt-dlp guarda la extracción completa en el directorio del job (`--print-to-file %()j`) y la primera descarga la reutiliza (`--load-info-json`).
6. **Descarga** — `-f` y `-S` del provider (o `fetchFallbackMedia`) → `TEMP_DIR/<uuid>/`. Con la duración ya conocida, el downloader pasa al provider el presupuesto de la entrega (`formatSort(budget)`, `ctx.sourceBudget`): duración, bytes disponibles y si va a R2. Así el provider elige una variante que el servidor puede comprimir a tiempo.
7. **Compresión o R2** — FFprobe comprueba que la descarga contiene una pista de vídeo real. Hasta 5 min (o Spotify `forceAttachment`), FFmpeg genera un MP4 dentro de `MAX_FILE_SIZE_MB`. Por encima de 5 min con R2, se prepara el MP4 para subirlo y enviar su URL. Ver [Límite de tiempo de FFmpeg](#límite-de-tiempo-de-ffmpeg).
8. **Entrega** — borra el reply de progreso; `channel.send` card (± caption) + media (adjunto o enlace; spoiler si aplica).
9. **Cleanup** — borra el jobDir; barrido oportunista de residuos viejos.

---

## Cola

- Un solo encode/descarga a la vez (evita FFmpeg/yt-dlp pisándose).
- El pipeline puede recorrer los perfiles de recuperación de un provider dentro del mismo job. Si conserva metadatos válidos al fallar la descarga, reutiliza la duración comprobada. Cada intento usa archivos distintos.
- Los encodes de adjuntos y R2 conservan la geometría de la fuente. FFmpeg aplica la rotación del vídeo y preserva su proporción de píxel. Para H.264 yuv420p, solo se rellena con un píxel cada lado impar. FFprobe verifica la geometría de salida.
- Un adjunto que no cabe con sus dimensiones originales pasa a R2 si la configuración y el proveedor lo permiten.
- `position === 0` → no mostrar UI de cola (arranca ya).
- Stages de progreso: `queued` | `metadata` | `download` | `compress` | `upload`.
- Throttle ~1.8 s + heartbeat 4 s (embeds que no parecen “muertos”).

---

## Calidad

| Modo | Uso |
|------|-----|
| `auto` | Defecto. Primera pasada rápida y dos pasadas de respaldo si la salida no cabe o falla. |
| `alta` | Mejor imagen; encode más lento (multipass si hace falta) |
| `rapida` | Presets rápidos, una pasada |

### Límite de tiempo de FFmpeg

Cada pasada tiene un presupuesto de tiempo: 1,4 × la duración en `auto` (0,9 × en `rapida`, 2 × en `alta`), entre 90 s y 13 min. La preparación para R2 tiene 1,2 × la duración, entre 2 y 25 min. Durante la pasada, `createPaceGuard` proyecta el tiempo total a partir del progreso de FFmpeg. Si la proyección supera el presupuesto, corta la pasada sin esperar al timeout:

- Si un preset más rápido (`superfast`, `ultrafast`) cabe con un 15 % de margen, se hace un único intento de rescate de una pasada con ese preset.
- Si no, el job falla con `ENCODE_TOO_SLOW` y el mensaje «El vídeo es demasiado pesado para comprimirlo a tiempo en este servidor». La cola sigue con el siguiente job.

La preparación para R2 (`ultrafast`) usa la misma protección, sin rescate. Un timeout de FFmpeg (`ETIMEDOUT`) tampoco provoca más intentos lentos.

Cada pasada escribe `[compress] pass … preset elapsedMs budgetMs status=ok|timeout|too_slow|failed`.

---

## Logs y auditoría

`logger.installConsoleFormatting()` (al arrancar `index.js`) prefija cada línea con la hora de `Europe/Madrid`, el nivel y, dentro de un comando, `req=<id de interacción> user=<usuario>`. El contexto viaja con `AsyncLocalStorage`. `jobQueue` enlaza cada tarea a su contexto con `AsyncResource.bind`, así que un job en cola conserva su `req` aunque lo arranque otro.

`audit.createJobAudit` escribe `<comando>.recibido` al empezar y una única línea al cerrar (`enviado`, `programado`, `fallido`, `envio_fallido`, `rechazado`). El pipeline rellena `audit.media` (`downloadAndPrepare`, `compressToLimit`, `prepareForHostedDelivery` y `prepareUploadedMedia` reciben `report`), así que un fallo conserva lo que ya se sabía. Formato y campos: [README › Logs y auditoría](../README.md#logs-y-auditoría).

## Explicación de fallos

`/video` y `/programar` clasifican cada error con `classifyDownloadError` (`utils/downloadError.js`):

- **Controlado**: mensajes redactados para el usuario (bloqueos de YouTube, Instagram o TikTok, duración, tamaño, `ENCODE_TOO_SLOW`, `ATTACHMENT_TOO_LARGE`…). Se muestran tal cual.
- **No controlado**: lo que llegaría como texto técnico (`yt-dlp no devolvió metadatos.`, un error de Discord al enviar, un fallo interno…). `services/errorExplainer.js` pide a un modelo barato de OpenRouter una explicación de una o dos frases en español: qué ha pasado y qué puede hacer el usuario. El modelo no arregla ni reintenta nada.

El modelo recibe solo el proveedor, la etapa y el error limpio. Se quitan los enlaces, las rutas, los identificadores largos y los tokens, y nunca recibe datos del usuario. Si no hay `OPENROUTER_API_KEY`, el modelo no responde en 6 s o devuelve un error, se muestra el mensaje de siempre. Las explicaciones repetidas salen de una caché en memoria. La línea `[audit]` añade `explicacion=ia|fallback`, `modelo_ia` e `ia_ms`; el error técnico sigue en `[video] fallido … detalle:`.

El error interno genérico de `index.js` también se explica cuando la respuesta ya estaba diferida. Si no hay explicación, se queda en «Error interno al procesar el comando.».

## Avisos de despliegue de Trollers Town

`services/trollersTownDeployments.js` observa el SHA que deja el script de despliegue en el VPS. Cuando cambia, reúne en GitHub los commits desde el último despliegue anunciado, lee la versión del juego y pide a OpenRouter las novedades, una nota de arquitectura y otra de funcionalidad y una mejora. Con eso envía un embed breve al canal configurado. Si OpenRouter falla, usa los títulos de los commits. El archivo de estado vive fuera del repositorio para impedir duplicados. Un fallo de GitHub, OpenRouter o Discord se registra y se reintenta en el siguiente ciclo, sin afectar a la cola de descargas.

## Publicaciones programadas

- `scheduleTime.js` convierte la próxima hora `HH:mm` de `Europe/Madrid` a una fecha UTC. La confirmación privada muestra la fecha y la hora. El horario que pasa durante el apagado mantiene su fecha original.
- `/video` prepara el resultado en `jobQueue`. `/programar` valida `MAX_UPLOAD_VIDEO_MB` antes de descargar un vídeo de la galería y usa la misma cola y `compressToLimit`. Borra el original después del encode. El texto y los archivos preparados se registran juntos antes de confirmar la publicación.
- `uploadedMedia.js` acepta las rutas `attachments` y `ephemeral-attachments` de la CDN de Discord y descarga cada adjunto con su firma intacta antes de guardar el trabajo.
- `scheduledPosts.js` publica primero la tarjeta de autor con el texto. Envía los adjuntos y el enlace en un segundo mensaje y registra la tarjeta como enviada para reintentar el contenido pendiente tras un reinicio. Para un vídeo alojado, guarda una copia local y sube a R2 al publicar. El directorio persistente queda fuera del barrido de temporales.
- `/programar` usa `providers/gifLinks.js` para obtener la URL directa antes de guardar una página de GIF. Intenta resolver también los enlaces de páginas que ya estaban pendientes. Publica el enlace directo para conservar el original. `gifCatalog.js` sigue entregando los trabajos que guardaron un identificador antes del cambio a enlaces.
- El worker revisa pendientes en `ClientReady`, valida el servidor y el canal de destino, y reintenta errores con espera progresiva. Tras confirmar Discord el envío, borra la copia local. Usa un nonce estable por mensaje para deduplicar reintentos recientes.

Aplica a **todos** los providers. Perfiles en `compressor.js` → `buildEncodeAttempts`.

---

## Entrega Discord

| Caso | Comportamiento |
|------|----------------|
| Clip ≤ `R2_LONG_VIDEO_SECONDS` (defecto 300) | Adjunto MP4 ≤ `MAX_FILE_SIZE_MB` |
| Clip > umbral y R2 activo | URL pública; no forzar 10 MB |
| Spotify videoclip | Siempre adjunto ≤10 MB (`forceAttachment`) |
| `descripcion:True` | Caption en la card (`resolveCaption` / meta); sin `*cursiva*` (Discord corta en saltos) |
| `spoiler:True` | `attachment.setSpoiler(true)` → nombre `SPOILER_…`; R2: `\|\|url\|\|` |
| `ver_juntos:True` | `offerWatchParty` abre una sala en el Worker `dc-downloader-watch` y añade el botón de enlace «🍿 Ver juntos». Si falla, el vídeo queda sin botón. Ver [Ver juntos](watch-party.md) |

---

## Ver también

- [Proveedores](providers.md)
- [Estructura del repo](structure.md)
- [Comandos](commands.md)
- Guía agentes: [`../AGENTS.md`](../AGENTS.md)
