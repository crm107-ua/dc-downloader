# Instalación y configuración

---

## Requisitos

- Node.js **≥ 20** para el bot. Para YouTube, usa **Node.js ≥ 22** o Deno **≥ 2.3** para el [solucionador EJS de yt-dlp](https://github.com/yt-dlp/yt-dlp/wiki/EJS).
- [FFmpeg](https://ffmpeg.org/) y [yt-dlp](https://github.com/yt-dlp/yt-dlp) en `PATH` (o rutas vía env / `bin/`)
- App Discord (token + Application ID)

Mantén yt-dlp al día. Los ejecutables oficiales se actualizan con `yt-dlp -U`. Confirma la ruta activa con `npm run verify:bins`.

---

## Instalación local

```bash
git clone <repo>
cd dc-downloader
cp .env.example .env   # editar valores
npm install
npm run register
npm start
```

### Invitación OAuth2

- Scopes: `bot` + `applications.commands`
- Permisos: Send Messages, Attach Files

```
https://discord.com/api/oauth2/authorize?client_id=TU_CLIENT_ID&permissions=2147485696&scope=bot%20applications.commands
```

Los slash commands se registran **por guild** (nunca globales, para no duplicar).

---

## Variables de entorno

Plantilla: [`.env.example`](../.env.example). **No** commits de `.env`.

| Variable | Obligatoria | Descripción | Defecto |
|----------|-------------|-------------|---------|
| `DISCORD_BOT_TOKEN` | Sí | Token del bot | — |
| `DISCORD_CLIENT_ID` | Sí | Application ID | — |
| `DISCORD_ALLOWED_GUILD_IDS` | No | IDs permitidos (coma). Vacío = todos | *(vacío)* |
| `BOT_OFFLINE` / `MAINTENANCE_MODE` | No | `1` → «Servidor apagado, prueba más tarde.» | `0` |
| `MAX_DURATION_SECONDS` | No | Tope pre-download | `1800` |
| `MAX_FILE_SIZE_MB` | No | Tope adjunto / encode | `10` |
| `MAX_UPLOAD_VIDEO_MB` | No | Tamaño máximo antes de descargar o comprimir un vídeo de la galería en `/programar` | `200` |
| `TEMP_DIR` | No | Workspace local | `./temp` |
| `TEMP_MAX_AGE_HOURS` | No | GC residuos locales | `24` |
| `SCHEDULE_DIR` | No | Directorio persistente de publicaciones, fuera de `TEMP_DIR` y de rutas públicas | `~/.dc-downloader/scheduled` |
| `KLIPY_API_KEY` | No | Clave de KLIPY autorizada para consultar sus GIF por slug desde el servidor | — |
| `COOKIES_FILE` / `COOKIES_FROM_BROWSER` | No | Auth yt-dlp opcional | — |
| `YT_DLP_BIN` / `FFMPEG_BIN` / `FFPROBE_BIN` | No | Rutas explícitas; vacío → sistema / `bin/` | — |
| `R2_ENABLED` | No | `1` = entrega por R2 para vídeos largos o que exceden el tope del adjunto con sus dimensiones originales | `0` |
| `R2_ACCOUNT_ID` / keys / `R2_BUCKET` / `R2_ENDPOINT` / `R2_PUBLIC_BASE_URL` | Si R2 | Credenciales S3 + URL pública | — |
| `R2_LONG_VIDEO_SECONDS` | No | Umbral adjunto vs R2 | `300` |
| `R2_MAX_STORAGE_GB` | No | Tope FIFO (margen bajo 10 GB gratis) | `9` |

Nunca imprimir el token en logs.

---

## Alcance por servidor

| Valor de `DISCORD_ALLOWED_GUILD_IDS` | Comportamiento |
|-------------------------------------|----------------|
| Vacío | Opera en cualquier servidor invitado |
| Lista de IDs | Solo esos; guilds ajenos → leave |

Al arrancar el log indica el modo. Con allowlist, los commands se registran solo en esos guilds; sin ella, en todos donde esté el bot (y al unirse a uno nuevo).

---

## Producción (PM2)

Config: [`ecosystem.config.js`](../ecosystem.config.js). App: **`dc-downloader`**.

```bash
pm2 start ecosystem.config.js
pm2 restart ecosystem.config.js --only dc-downloader --update-env
pm2 logs dc-downloader
```

- Instala el ejecutable oficial `yt-dlp_linux` como `bin/yt-dlp`, la ruta que configura PM2 para este bot. El ejecutable autocontenido incluye EJS y funciona sin actualizar el Python de Ubuntu 22.04. Comprueba el SHA-256 publicado con la [release](https://github.com/yt-dlp/yt-dlp/releases/latest).
- Para actualizar el ejecutable, prueba una copia con `./yt-dlp -U` y los casos de YouTube antes de sustituir `bin/yt-dlp`.
- Tras deploy de JS: `pm2 restart dc-downloader` (re-registra commands al boot).
- **No** reiniciar ni parar otros procesos PM2 del mismo host.
- Un solo proceso con el mismo token (no local + prod a la vez).
- En `pm2 stop` / SIGTERM el bot drena la cola (~12 s) y responde «Servidor apagado…» a comandos nuevos.
- Para recuperar publicaciones tras reiniciar el VPS, PM2 debe arrancar con el sistema y restaurar `dc-downloader`. Mantén sincronizado el reloj del sistema. El bot convierte los horarios con `Europe/Madrid`.

### Logs

PM2 escribe en `~/.pm2/logs/dc-downloader-out.log` (INFO, `[audit]`) y `~/.pm2/logs/dc-downloader-error.log` (WARN y ERROR, con la causa técnica). Cada línea empieza por `DD/MM/AAAA HH:mm:ss CET|CEST | NIVEL |`. Dentro de un comando, la línea incluye también `req=<id> user=<usuario>`. El formato de `[audit]` y las consultas habituales están en [README › Logs y auditoría](../README.md#logs-y-auditoría).

```bash
pm2 logs dc-downloader --lines 100 --nostream
grep '\[audit\].*estado=error' ~/.pm2/logs/dc-downloader-out.log
```

---

## Pruebas sin Discord

```bash
npm run test:download
npm run test:download -- youtube
npm run test:download -- youtube-403
npm run test:download -- heavy   # vídeos 4K/AV1 que agotaban el tiempo de FFmpeg; ejecutar en el VPS
node --test scripts/test-youtube-fallback.js
node --test scripts/test-video-dimensions.js
node --test scripts/test-scheduled-posts.js
node --test scripts/test-encode-guard.js
node --test scripts/test-logging.js
npm run test:e2e
npm run test:e2e -- spotify_amor
npm run verify:bins
```

Salida en `TEMP_DIR/test-out/`.

---

## Ver también

- [Comandos](commands.md)
- [Solución de problemas](troubleshooting.md)
- Uso humano: [`../USO.md`](../USO.md)
