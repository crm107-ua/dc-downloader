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
| `INTERACTIONS_SECRET` / `INTERACTIONS_WORKER_URL` | No | Comandos por el Worker de Cloudflare, que avisa y guarda peticiones con el servidor apagado. Ver [Interacciones](interactions.md) | — |
| `INTERACTIONS_PORT` | No | Puerto local del receptor (solo `127.0.0.1`) | `8793` |
| `CLOUDFLARED_TUNNEL_TOKEN` / `CLOUDFLARED_BIN` | No | Token y ruta del túnel `dc-downloader` que arranca el bot | — / `cloudflared` |
| `CF_API_TOKEN` / `CF_ACCOUNT_ID` / `CF_KV_NAMESPACE_ID` / `INTERACTIONS_ORIGIN_URL` | No | Solo para publicar el Worker con `scripts/deploy-interactions-worker.js` | — |
| `MAX_DURATION_SECONDS` | No | Tope pre-download | `1800` |
| `MAX_FILE_SIZE_MB` | No | Tope adjunto / encode | `10` |
| `MAX_UPLOAD_VIDEO_MB` | No | Tamaño máximo antes de descargar o comprimir un vídeo de la galería en `/programar` | `200` |
| `TEMP_DIR` | No | Workspace local | `./temp` |
| `TEMP_MAX_AGE_HOURS` | No | GC residuos locales | `24` |
| `SCHEDULE_DIR` | No | Directorio persistente de publicaciones, fuera de `TEMP_DIR` y de rutas públicas | `~/.dc-downloader/scheduled` |
| `KLIPY_API_KEY` | No | Clave de KLIPY autorizada para consultar sus GIF por slug desde el servidor | — |
| `OPENROUTER_API_KEY` | No | Explica al usuario en una o dos frases los fallos no controlados. Ver [Arquitectura › Explicación de fallos](architecture.md#explicación-de-fallos) | — |
| `OPENROUTER_MODEL` | No | Modelo de OpenRouter para esas explicaciones | `deepseek/deepseek-v4.1-flash-1214` |
| `WATCH_PARTY_URL` / `WATCH_PARTY_API_URL` / `WATCH_PARTY_SECRET` | No | Botón «🍿 Ver juntos» con `/video ver_juntos:True`. `API_URL` (opcional) es donde el bot crea las salas. El secreto debe coincidir con el del Worker. Ver [Ver juntos](watch-party.md) | — |
| `COOKIES_FILE` / `COOKIES_FROM_BROWSER` | No | Auth yt-dlp opcional | — |
| `YOUTUBE_COOKIES_FILE` | No | Cookies de una cuenta secundaria de YouTube. Solo se usan cuando fallan las rutas anónimas. Ver [Ruta de YouTube con cuenta](#ruta-de-youtube-con-cuenta) | — |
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
- En `pm2 stop` / SIGTERM el bot drena la cola (~12 s). Con el Worker activo, cierra antes el túnel y el Worker guarda los comandos nuevos para el siguiente arranque; sin él, responde «Servidor apagado…».
- Con el Worker activo, el túnel `dc-downloader` es un proceso hijo del bot: no hay otra app de PM2 que gestionar. Ver [Interacciones](interactions.md).
- El Worker se publica aparte, con `node scripts/deploy-interactions-worker.js` en el VPS. Reiniciar el bot no lo actualiza. Ver [Actualizar el Worker](interactions.md#actualizar-el-worker).
- Para recuperar publicaciones tras reiniciar el VPS, PM2 debe arrancar con el sistema y restaurar `dc-downloader`. Mantén sincronizado el reloj del sistema. El bot convierte los horarios con `Europe/Madrid`.

### Ruta de YouTube con cuenta

«Sign in to confirm you're not a bot» es una restricción que YouTube aplica a la IP del servidor. Sin cuenta, el bot prueba varias rutas anónimas (ver [Proveedores](providers.md#plataformas)). Si YouTube restringe la IP entera, solo una sesión iniciada lo evita. Por eso el último perfil usa una cuenta y solo se ejecuta cuando las rutas anónimas fallan.

1. Usa una cuenta de Google secundaria, nunca la personal. YouTube puede limitar una cuenta que descarga desde un servidor.
2. En una ventana privada, inicia sesión en youtube.com y exporta las cookies en formato Netscape (extensión «Get cookies.txt LOCALLY» o equivalente). Cierra la ventana sin cerrar sesión: si vuelves a usar esa sesión en el navegador, YouTube rota las cookies. Guía de yt-dlp: [Exporting YouTube cookies](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies).
3. Cópialas al VPS fuera de git y fuera de rutas servidas por el servidor web, con permisos solo para el usuario del bot:

   ```bash
   install -d -m 700 ~/.dc-downloader
   install -m 600 youtube-cookies.txt ~/.dc-downloader/youtube-cookies.txt
   echo "YOUTUBE_COOKIES_FILE=$HOME/.dc-downloader/youtube-cookies.txt" >> /var/www/html/dc-downloader/.env
   pm2 restart dc-downloader
   ```

4. Comprueba el arranque: `[youtube] ruta con cuenta: activa`. Cada vídeo que la use deja `ruta=account-cookies` en su línea `[audit]`.

yt-dlp reescribe el archivo con las cookies renovadas, así que debe poder escribir en él. `.gitignore` ya excluye `youtube-cookies.txt` y `cookies*.txt`.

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
node --test scripts/test-photo-posts.js
node --test scripts/test-interactions.js
node --test scripts/test-error-explainer.js
node --test scripts/test-watch-party.js
npm run test:download -- tiktok-photo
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
