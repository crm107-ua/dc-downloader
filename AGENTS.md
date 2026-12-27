# AGENTS.md — Guía para agentes e IAs

Documento de orientación para cualquier agente (humano o IA) que trabaje en **dc-downloader**.  
Léelo **antes** de cambiar código. Prioriza cambios mínimos, el contrato de providers y no romper la cola ni los límites de Discord.

Entrada Claude: [`CLAUDE.md`](CLAUDE.md). Hub humano: [`README.md`](README.md). Detalle largo: [`docs/`](docs/).

---

## Índice

1. [Qué es este proyecto](#qué-es-este-proyecto)
2. [Principios no negociables](#principios-no-negociables)
3. [Mapa del código](#mapa-del-código)
4. [Flujo runtime](#flujo-runtime)
5. [Dónde tocar cada cosa](#dónde-tocar-cada-cosa)
6. [Proveedores](#proveedores)
7. [Cola, progreso y calidad](#cola-progreso-y-calidad)
8. [Configuración y secretos](#configuración-y-secretos)
9. [Comandos npm y tests](#comandos-npm-y-tests)
10. [Producción](#producción)
11. [Anti-patrones](#anti-patrones)
12. [Checklist de cambio](#checklist-de-cambio)

---

## Qué es este proyecto

Bot Discord (Node.js, CommonJS, discord.js v14) que:

1. Recibe `/video url` (+ `programar` / `descripcion` / `spoiler` opcionales) y `/programar hora [texto] [video] [imagen] [gif]`. `/programar` requiere al menos un contenido y `gif` solo admite un enlace HTTPS.
2. Resuelve el proveedor por hostname (Spotify puede `resolveSource` → YouTube).
3. Encola el job (un solo encode/descarga a la vez).
4. Comprueba duración **antes** de descargar.
5. Descarga con **yt-dlp**, comprime con **FFmpeg** bajo `MAX_FILE_SIZE_MB` (o R2 si >5 min).
6. Envía card (+ caption si `descripcion`) y media (± spoiler); limpia el temp del job.

Firma / autoría: **by Wanikoko**.

Profundidad: [`docs/architecture.md`](docs/architecture.md).

---

## Principios no negociables

1. **Allowlist de guilds (opcional)** — Si `DISCORD_ALLOWED_GUILD_IDS` tiene IDs, solo esos servidores; vacío = cualquiera. Con allowlist, guilds ajenos → leave.
2. **Duración pre-download** — Rechazar videos largos antes de bajarlos.
3. **Tope de tamaño** — El adjunto debe caber en el límite Discord (`MAX_FILE_SIZE_MB`, defecto 10).
4. **Providers aislados** — No meter lógica de plataforma en `downloader.js` / `compressor.js` / comandos.
5. **Cola global** — No lanzar varios FFmpeg/yt-dlp en paralelo; usar `jobQueue`.
6. **Sin secretos en git** — Nunca commit de `.env`, tokens ni cookies.
7. **PM2 ajeno** — En el VPS, reiniciar solo `dc-downloader`; no tocar otros procesos PM2.
8. **Docs al día** — Si cambias UX o arquitectura: `README.md` (hub), `docs/*`, `USO.md`, este archivo y `CLAUDE.md` si aplica.

---

## Mapa del código

Árbol completo: [`docs/structure.md`](docs/structure.md).

```
src/
  index.js                 # Boot, Client, guild guard, InteractionCreate
  register-commands.js     # Slash commands SOLO por guild (no globales)
  config.js                # getConfig, isGuildAllowed, parseAllowedUrl

  commands/
    video.js               # /video — defer, cola, caption, spoiler, hora opcional
    programar.js           # /programar — hora y combinación de texto, vídeo e imagen o GIF
    help.js                # /help ephemeral

  providers/
    contract.js            # Contrato + matchesHost
    index.js               # PROVIDERS[] — ÚNICO sitio para registrar
    formats.js             # Selectores -f compartidos
    x | reddit | youtube | tiktok | instagram | facebook | spotify

  services/
    downloader.js          # Pipeline: meta → download → compress|R2 → cleanup
    compressor.js          # FFmpeg; modos rapida|auto|alta + hosted HQ
    r2Storage.js           # Cloudflare R2 (vídeos >5 min)
    jobQueue.js            # FIFO global enqueue()
    scheduledPosts.js      # Publicaciones persistentes y recuperación
    uploadedMedia.js       # Adjuntos Discord → compresor compartido
    tempCleanup.js         # Barrido TEMP_DIR + presupuesto R2
    interactionsServer.js  # Receptor local de lo que reenvía el Worker (túnel)
    pendingInteractions.js # Peticiones guardadas con el servidor apagado → canal/DM al volver
    tunnel.js              # cloudflared como proceso hijo
    errorExplainer.js      # Fallos no controlados → explicación corta (OpenRouter)
    watchParty.js          # Sala «Ver juntos» + botón bajo el vídeo

  utils/
    progress.js            # Embed progreso + heartbeat + UI cola
    bins.js                # ffmpeg / ffprobe / yt-dlp
    botAvailability.js     # BOT_OFFLINE + drain SIGTERM
    downloadError.js       # Mensajes de error al usuario
    logger.js              # Hora de Madrid + nivel + req/usuario en cada línea de PM2
    audit.js               # Línea [audit] por job: usuario, proveedor, flags, fuente, salida, tiempos, error
```

| Pregunta | Archivo |
|----------|---------|
| ¿Dónde se aceptan slash commands? | `src/index.js` |
| ¿Dónde se define `/video`? | `src/commands/video.js` |
| ¿Dónde se valida la URL? | `src/config.js` → `parseAllowedUrl` |
| ¿Dónde se añade un sitio nuevo? | `src/providers/<id>.js` + `index.js` |
| ¿Dónde se descarga? | `src/services/downloader.js` |
| ¿Dónde se comprime? | `src/services/compressor.js` |
| ¿Dónde está la cola? | `src/services/jobQueue.js` |
| ¿Dónde se pinta el %? | `src/utils/progress.js` |
| ¿Dónde se leen límites? | `src/config.js` ← env |
| ¿Dónde se registra quién pidió qué y cómo acabó? | `src/utils/audit.js` (líneas `[audit]`) |
| ¿Qué ve el usuario si algo falla? | `utils/downloadError.js` (`classifyDownloadError`) + `services/errorExplainer.js` ([explicación de fallos](docs/architecture.md#explicación-de-fallos)) |
| ¿Cómo funciona «🍿 Ver juntos»? | `src/services/watchParty.js` + `worker/watch-room.mjs` + `worker/watch-page.html` ([docs/watch-party.md](docs/watch-party.md)) |
| ¿Qué pasa si el servidor está apagado? | `worker/interactions.mjs` + `src/services/pendingInteractions.js` ([docs/interactions.md](docs/interactions.md)) |

---

## Flujo runtime

```
InteractionCreate (/video)
  → allowlist guild / BOT_OFFLINE
  → parseAllowedUrl + resolveProvider
  → deferReply
  → (Instagram) listMediaChoices → si carrusel, Select Menu 1..N (vídeo/foto)
  → createProgressReporter
  → jobQueue.enqueue(() => downloadAndPrepare(... playlistItem/mediaKind))
       → onQueued → UI "En cola" si position > 0
       → onStart  → metadata
       → fetchMetadata (yt-dlp) → assertDuration  (omitido en fotos)
       → downloadRaw (yt-dlp -f + -S formatSort(budget) | thumbnail si foto | fetchFallbackMedia)
       → compressToLimit (FFmpeg + pace guard)  (omitido en fotos; R2 si >5 min)
  → deleteReply + channel.send(author card ± caption) + channel.send(files|R2 ± spoiler)
  → cleanup jobDir · audit.succeed/fail → una línea [audit]
```

- Los comandos usan modo **`auto`**. El compresor conserva `rapida` y `alta` para uso interno.
- Las publicaciones programadas guardan el mensaje y el archivo preparado en `SCHEDULE_DIR`. El worker usa `Europe/Madrid` para interpretar la hora y envía lo pendiente al conectar.
- Al entregar una publicación programada, el worker envía primero la tarjeta de autor con el texto. Si hay adjuntos o enlace, guarda el estado de la tarjeta y envía el contenido en el mensaje siguiente.
- `/programar` descarga adjuntos normales y temporales de Discord con la URL firmada que recibe. `[upload]` registra el tipo de fallo sin guardar la URL firmada en los logs.
- `/programar` resuelve páginas de GIF con `providers/gifLinks.js` y publica el enlace directo después de la tarjeta de autor. `gifCatalog.js` permite publicar trabajos anteriores con un identificador de GIF guardado.
- **Descripción:** `descripcion` → `provider.resolveCaption` o meta yt-dlp; sin `*cursiva*`.
- **Spoiler:** `attachment.setSpoiler(true)` → `SPOILER_…`; R2: `||url||`.

Detalle: [`docs/architecture.md`](docs/architecture.md) · UX: [`docs/commands.md`](docs/commands.md).

---

## Dónde tocar cada cosa

| Objetivo | Qué editar | Qué no tocar |
|----------|------------|--------------|
| Nuevo proveedor | `providers/<id>.js` + `providers/index.js` | downloader/compressor |
| Mejorar encode | `compressor.js` (`buildEncodeAttempts`) | providers (salvo source `-f` / `-S`) |
| Encode demasiado lento / timeout FFmpeg | Provider: `formatSort(budget)` para bajar una variante adecuada. `compressor.js`: `createPaceGuard` / `rescuePresetFor` | Subir timeouts o encadenar presets lentos (bloquean la cola) |
| Logs / auditoría | `utils/audit.js` (campos), `utils/logger.js` (prefijo), `report` en downloader/compressor | `console.log` sueltos con datos de usuario o URLs firmadas |
| Mensaje de un error nuevo | Si es para el usuario: mensaje en `downloadError.js` o regex/código en `USER_FACING`. Si no, lo explica `errorExplainer.js` | Enviar al modelo URLs, rutas, tokens o datos del usuario; dejar que el modelo arregle o reintente |
| «Ver juntos» (sala, sincronización, chat, diseño, contador) | `worker/watch-room.mjs`, `worker/watch-page.html` y publicar con `scripts/deploy-watch-worker.js`; botón y contador en `services/watchParty.js` (`offerWatchParty`, `createPresenceUpdater`); ruta `/watch/presence` en `interactionsServer.js` | Que un fallo de la sala impida publicar el vídeo; pintar chat o nombres con `innerHTML`; scripts inline sin nonce o librerías sin versión fija/SRI |
| Cambiar barra / textos UI | `utils/progress.js`, `commands/help.js` | — |
| Opción slash nueva | `commands/video.js` (+ restart / `register`) | — |
| Límite duración/tamaño | `.env` / `config.js` | Hardcodear en providers |
| Cookies | `.env` `COOKIES_*` | Meter cookies en código |
| Cola / paralelismo | `jobQueue.js` | Quitar enqueue de `video.js` |
| YouTube URL weird | `providers/youtube.js` `normalizeUrl` | Truncar stdout a mano |
| YouTube 403 / age-gate / bot-check | `youtube.js` `ytdlpRecovery` (`profiles(config)`, `reuseMetadata`) y `fetchFallbackMedia`; yt-dlp y EJS al día; versiones de `INNERTUBE_CLIENTS` alineadas con yt-dlp | Repetir el mismo perfil tras un 403, pedir `COOKIES_FILE` al usuario, usar la cuenta antes de las rutas anónimas o hacer pruebas masivas desde el VPS |
| Spotify → MV YouTube bot-check | `spotify.js` (Piped/Invidious) + format/fallback de YouTube | Pedir cookies YouTube |
| Instagram carrusel | `instagram.js` `listMediaChoices` + UI en `video.js` | Forzar siempre el primer ítem |
| Instagram freeze / VP9 | format `3/2/1` + compressor sin `-c copy` de no-H.264 | Mezclar DASH VP9 con stream copy |
| Instagram restringido / rate-limit | `listMediaChoices` soft-fail (no abortar `/video`) + `fetchFallbackMedia` multi-API | Abortar en “No se pudo preparar el carrusel”; cookies obligatorias |
| Vídeo más pequeño en Discord | `compressor.js`: conservar los píxeles, la orientación y el SAR de la fuente. La variante que se descarga la elige el provider con `formatSort(budget)` | Reescalar en el compressor por bitrate, calidad, duración o proveedor |
| Vídeos >5 min | `r2Storage.js` (upload HQ si ya H.264) | Comprimir a 10 MB |
| R2 almacenamiento | FIFO `enforceStorageBudget` (~9 GB) | Borrar por edad como temp |
| Facebook reel / fb.watch | `providers/facebook.js` + registry | Lógica FB en downloader |
| TikTok publicación de fotos (`/photo/`) | `tiktok.js` `fetchFallbackMedia` → `images`; MP4 genérico en `downloadSlideshow` / `renderSlideshow` | Tomar la música (`play`) por el vídeo |
| Spotify track → videoclip | `spotify.js` `resolveSource`: no previews ~30 s; duración ≈ track (≥55%); MV / `Artista - Título`; adjunto ≤10 MB | Álbumes/playlists |
| `/video descripcion` | `video.js` + `resolveCaption` / `cleanPostCaption` (X: fxtwitter) | Truncar con `…` ni aplastar saltos |
| Reddit anti-bot / `/s/` / mudo | `reddit.js` `fetchFallbackMedia`: resolver post; **DASH/HLS primero** (CMAF ≈ sin audio) | Pedir cookies; preferir CMAF |
| Reddit GIF/imagen 403 `i.redd.it` | mismo fallback CDN | Pedir cookies Reddit al usuario |
| Captions Reddit/IG/X | `resolveCaption` por provider; no `*cursiva*` | Truncar / aplastar saltos |
| `/video spoiler` | `attachment.setSpoiler(true)` | `{ spoiler: true }` en el ctor (discord.js lo ignora) |

---

## Proveedores

Contrato mínimo (`contract.js`):

- `id`, `label`, `hosts` (y/o `matches(host)`)
- `formatSelector()` → string para `yt-dlp -f`
- `extraArgs()` → `string[]`
- Opcional: `formatSort(budget)`, `analyzeMeta`, `normalizeUrl`, `resolveSource`, `resolveCaption`, `listMediaChoices`, `fetchFallbackMedia`
- `formatSort(budget)` devuelve el `-S` de yt-dlp a partir de `{ durationSeconds, targetBytes, hostedDelivery }`. YouTube lo usa para no bajar 4K/AV1 que luego habría que recodificar a 10 MB. `fetchFallbackMedia` recibe el mismo presupuesto en `ctx.sourceBudget`.
- `ytdlpRecovery` configura perfiles de reintento y validaciones del provider. Los intentos se ejecutan en serie dentro del mismo job. `profiles` puede ser una función de `config` (p. ej. la ruta con cuenta de YouTube si existe `YOUTUBE_COOKIES_FILE`). `reuseMetadata` hace que la primera descarga use la extracción de metadatos guardada, una petición al reproductor por vídeo en vez de dos.
- Cada job guarda en `report.route` la ruta que entregó el vídeo (`ruta` en `[audit]`).
- Si el fallback trae pistas separadas, `fetchFallbackMedia` devuelve `directUrl` para el vídeo y `audioUrl` para el audio. El pipeline las une y valida la pista de vídeo antes de entregar el archivo.

Registry: `PROVIDERS` en `providers/index.js`.  
**Regla:** si algo solo aplica a un sitio, va al módulo del provider.

Tablas y pitfalls: [`docs/providers.md`](docs/providers.md).

---

## Cola, progreso y calidad

### jobQueue

- `enqueue(task, { onQueued, onStart })`
- Un `active` a la vez; waiters FIFO.
- `position === 0` → no UI de cola; `>= 1` → “En cola”.

### progress

- Throttle ~1.8 s + heartbeat 4 s.
- Stages: `queued` | `metadata` | `download` | `compress` | `upload`.

### compressor

- `normalizeQualityMode` → defecto **`auto`**.
- Perfiles en `buildEncodeAttempts(videoBitrateKbps, qualityMode)`.
- `auto` empieza en una pasada rápida, comprueba los bytes y la geometría, y recurre a dos pasadas cuando hace falta.
- `[audit]` registra por job la latencia de cada etapa, la fuente, la salida y el encode. `[compress] pass` mide cada pasada de FFmpeg. Los logs de x264 residen en el directorio del job durante el encode.
- Cada pasada tiene presupuesto de tiempo. Si la proyección lo supera, `createPaceGuard` corta la pasada. Se hace un único rescate con `superfast`/`ultrafast` si cabe; si no, falla con `ENCODE_TOO_SLOW`. Nunca se encadenan presets más lentos tras un timeout.
- Los perfiles conservan la geometría y ajustan el bitrate. Si un borde tiene longitud impar, el encode H.264 añade un píxel en ese borde para yuv420p.
- Si el archivo rebasa el límite del adjunto con sus dimensiones originales, el bot puede usar R2 cuando está disponible y el provider admite ese tipo de entrega.
- Interaction Discord ~15 min → no encolar jobs enormes sin aviso.

---

## Configuración y secretos

Leídas en `getConfig()` — lista completa: [`docs/setup.md`](docs/setup.md) y [`.env.example`](.env.example).

| Env | Uso |
|-----|-----|
| `DISCORD_BOT_TOKEN` / `DISCORD_CLIENT_ID` | Login / registro commands |
| `DISCORD_ALLOWED_GUILD_IDS` | Allowlist (vacío = todos) |
| `MAX_DURATION_SECONDS` / `MAX_FILE_SIZE_MB` | Pre-check / tope adjunto |
| `MAX_UPLOAD_VIDEO_MB` | Tamaño original permitido para vídeo de galería (defecto 200) |
| `TEMP_DIR` / `TEMP_MAX_AGE_HOURS` | Workspace + GC |
| `SCHEDULE_DIR` | Datos programados persistentes fuera de TEMP_DIR |
| `KLIPY_API_KEY` | Clave opcional autorizada para buscar GIF por slug desde el servidor |
| `WATCH_PARTY_URL` / `WATCH_PARTY_API_URL` / `WATCH_PARTY_SECRET` | Botón «🍿 Ver juntos» (`/video ver_juntos:True`) y su contador. `URL` es la pública del botón (`ver.trollers.es`); `API_URL`, donde el bot crea salas (workers.dev). El secreto es el mismo que el del Worker `dc-downloader-watch` |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | Explicación de fallos no controlados (por defecto `deepseek/deepseek-v4.1-flash-1214`) |
| `TROLLERS_TOWN_DEPLOY_NOTIFY` / `TROLLERS_TOWN_UPDATES_CHANNEL_ID` | Aviso del último despliegue confirmado de Trollers Town en Discord |
| `TROLLERS_TOWN_REPOSITORY` / `TROLLERS_TOWN_DEPLOY_FILE` / `TROLLERS_TOWN_DEPLOY_STATE_FILE` | Repositorio, SHA confirmado y estado anti-duplicados del observador |
| `R2_*` / `R2_MAX_STORAGE_GB` | Vídeos >5 min; FIFO ≤9 GB |
| `COOKIES_FILE` / `COOKIES_FROM_BROWSER` | yt-dlp auth opcional |
| `YOUTUBE_COOKIES_FILE` | Cuenta secundaria de YouTube, solo como última ruta tras «not a bot» |
| `BOT_OFFLINE` / `MAINTENANCE_MODE` | Apagado lógico |
| `INTERACTIONS_SECRET` / `INTERACTIONS_WORKER_URL` / `INTERACTIONS_PORT` | Comandos por el Worker de Cloudflare |
| `CLOUDFLARED_TUNNEL_TOKEN` / `CLOUDFLARED_BIN` | Túnel `dc-downloader` (hijo del bot) |
| `YT_DLP_BIN` / `FFMPEG_BIN` / `FFPROBE_BIN` | Binarios explícitos |

Nunca imprimir el token. No subir `.env`.  
En `pm2 stop` / SIGTERM: «Servidor apagado…» mientras drena la cola (~12 s).

---

## Comandos npm y tests

```bash
npm start
npm run register
npm run test:download
npm run test:download -- youtube
npm run test:download -- youtube-403
npm run test:download -- heavy
node --test scripts/test-video-dimensions.js scripts/test-scheduled-posts.js scripts/test-youtube-fallback.js scripts/test-encode-guard.js scripts/test-logging.js scripts/test-photo-posts.js scripts/test-interactions.js scripts/test-error-explainer.js scripts/test-watch-party.js
npm run test:e2e
npm run verify:bins
```

Salida CLI en `temp/test-out/`.

---

## Producción

- App PM2: **`dc-downloader`** (`ecosystem.config.js`).
- Tras deploy: `pm2 restart dc-downloader` (re-registra commands al boot).
- yt-dlp autocontenido en `bin/yt-dlp`, según `ecosystem.config.js`.
- No tocar otros procesos PM2.
- El túnel `dc-downloader` corre como hijo del bot (no es otra app PM2).
- Para probar el flujo de servidor apagado desde Discord sin pararlo: `node scripts/simulate-offline.js on|off <idDiscord>` en el VPS ([docs/interactions.md](docs/interactions.md#probar-sin-apagar-el-servidor)). Nunca pares `dc-downloader` para probarlo.
- **El Worker de Cloudflare es un despliegue aparte.** Si cambias `worker/interactions.mjs`, copia `worker/` al VPS y ejecuta allí `node scripts/deploy-interactions-worker.js`. Lee las credenciales del `.env` (`CF_*`, `INTERACTIONS_*`). Reiniciar `dc-downloader` no actualiza el Worker. Pasos, contrato y rollback en [docs/interactions.md](docs/interactions.md#actualizar-el-worker).
- **El Worker de «Ver juntos» (`dc-downloader-watch`, `ver.trollers.es`) también se publica aparte:** si cambias `worker/watch*`, ejecuta `node scripts/deploy-watch-worker.js` en el VPS ([docs/watch-party.md](docs/watch-party.md#actualizar-el-worker)).
- Un solo proceso con el mismo token.

Más: [`docs/setup.md`](docs/setup.md#producción-pm2).

---

## Anti-patrones

- `if (platform === 'youtube')` en downloader/compressor (salvo casos genéricos documentados).
- Registrar commands **globales** además de guild.
- Varios encodes en paralelo “para ir más rápido”.
- Truncar stdout de `--dump-json` (rompe JSON de YouTube).
- Preferir CMAF de Reddit sobre DASH (vídeo mudo).
- Commit de `.env`, cookies o claves SSH.
- Reintroducir el selector `calidad` de Discord al editar los perfiles internos.
- Subir `MAX_FILE_SIZE_MB` por encima del límite real de Discord sin avisar.
- Spoiler vía opciones del constructor de `AttachmentBuilder`.
- Bajar siempre la resolución máxima de YouTube (4K/AV1) para un adjunto de 10 MB: el encode en el VPS agota el tiempo y bloquea la cola.
- Reintentar un encode que agotó el tiempo con presets más lentos (`medium`, dos pasadas).
- Escribir en logs URLs firmadas completas o el token.
- Dar por desplegado un cambio del Worker tras reiniciar el bot: el Worker solo cambia con `scripts/deploy-interactions-worker.js`.
- Poner `INTERACTIONS_SECRET`, `INTERACTIONS_WORKER_URL` o `CLOUDFLARED_TUNNEL_TOKEN` en el `.env` local: el bot local abriría otro conector del túnel y recibiría comandos de producción.
- Tocar el Worker `server-off` o el túnel `server-casa` de la cuenta: son de otros servicios.

---

## Checklist de cambio

- [ ] ¿Cabe en provider vs pipeline correcto?
- [ ] ¿La cola sigue serializando jobs?
- [ ] ¿`calidad` default = `auto`?
- [ ] ¿Duración pre-download?
- [ ] ¿MP4 / R2 respetan los topes?
- [ ] ¿Temp del job se limpia en éxito y error?
- [ ] ¿El job deja su línea `[audit]` en éxito, rechazo y error?
- [ ] ¿`README` / `docs/*` / `USO` / `AGENTS` al día si cambió UX o arquitectura?
- [ ] ¿Sin secretos en el diff?
- [ ] ¿En prod solo se reinició `dc-downloader`?
- [ ] ¿Si cambió `worker/watch*`, se publicó con `scripts/deploy-watch-worker.js` y se comprobó (`404` en una sala inexistente, `401` en `POST /rooms` sin secreto)?
- [ ] ¿Si cambió `worker/interactions.mjs`, se publicó con `scripts/deploy-interactions-worker.js` y se comprobó (`401` sin firma, `/pending` con secreto)?
- [ ] ¿Si cambió el contrato entre el Worker y el bot, el primero en publicarse acepta los dos formatos?

---

## Referencias

| Recurso | Ruta |
|---------|------|
| Uso humano | [`USO.md`](USO.md) |
| Hub docs | [`README.md`](README.md) |
| Arquitectura | [`docs/architecture.md`](docs/architecture.md) |
| Providers | [`docs/providers.md`](docs/providers.md) |
| Setup / env / PM2 | [`docs/setup.md`](docs/setup.md) |
| Troubleshooting | [`docs/troubleshooting.md`](docs/troubleshooting.md) |
| Contrato código | [`src/providers/contract.js`](src/providers/contract.js) |
