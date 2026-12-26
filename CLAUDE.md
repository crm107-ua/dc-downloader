# CLAUDE.md — entrada para Claude / agentes

Antes de cambiar código, lee en este orden:

1. **[`AGENTS.md`](AGENTS.md)** — principios, mapa, “dónde tocar”, anti-patrones, checklist.
2. **[`docs/architecture.md`](docs/architecture.md)** — flujo runtime, cola, R2, entrega Discord.
3. **[`docs/providers.md`](docs/providers.md)** — contrato y pitfalls por plataforma.

Documentación humana (hub): [`README.md`](README.md) · uso corto: [`USO.md`](USO.md).

---

## Reglas cortas (no negociables)

- Providers aislados: nada de `if (platform === …)` en downloader/compressor/comandos.
- Cola global: un solo FFmpeg/yt-dlp a la vez (`jobQueue`).
- Los reintentos de YouTube se configuran en `src/providers/youtube.js` y se ejecutan en el job original.
- Duración **antes** de descargar y adjunto ≤ `MAX_FILE_SIZE_MB`. Los vídeos de más de 5 min se entregan por R2.
- Compresión con las dimensiones y orientación de la fuente para todos los proveedores. R2 también admite vídeos que excedan el límite del adjunto con sus dimensiones originales, salvo si el provider exige adjunto.
- `auto` prueba una pasada rápida antes del respaldo de dos pasadas. Cada pasada tiene un presupuesto de tiempo: si no cabe, se hace un único rescate con un preset más rápido o falla con `ENCODE_TOO_SLOW`. Nunca se reintenta con presets más lentos.
- El provider elige la variante de la fuente según el presupuesto de la entrega (`formatSort(budget)`). YouTube no baja 4K/AV1 para un adjunto de 10 MB.
- YouTube extrae cada vídeo una sola vez (`reuseMetadata`). Ante «not a bot» recorre rutas anónimas con otros clientes. La cuenta del servidor (`YOUTUBE_COOKIES_FILE`) va siempre en último lugar y sus cookies nunca entran en git.
- Cada job deja una línea `[audit]` (`utils/audit.js`) con usuario, proveedor, flags, fuente, salida, encode, tiempos y error. Toda línea de PM2 lleva hora de Madrid y `req`. No escribas en los logs URLs firmadas ni el token.
- `/video` y `/programar` usan `auto`. Guarda los envíos programados en `SCHEDULE_DIR`, fuera del barrido de temporales. Al entregarlos, envía primero la tarjeta de autor y guarda su estado antes de enviar los adjuntos o enlaces.
- En `/programar`, valida el tope de vídeo de galería antes de descargar, borra el original después de comprimir y retira los adjuntos preparados tras el envío.
- En `/programar`, resuelve las páginas de GIF con `providers/gifLinks.js` y conserva el enlace directo al publicar después de la tarjeta de autor.
- Con el servidor apagado, el Worker (`worker/interactions.mjs`) avisa y guarda `/video` y `/programar`. Al volver, el bot borra cada petición del Worker antes de ejecutarla y responde por canal o DM ([`docs/interactions.md`](docs/interactions.md)).
- El Worker se publica aparte: tras cambiar `worker/interactions.mjs`, ejecuta `node scripts/deploy-interactions-worker.js` en el VPS. Lee `CF_*` e `INTERACTIONS_*` del `.env`. Reiniciar el bot no lo actualiza. No toques `server-off` ni `server-casa`. En el `.env` local no pongas el secreto ni el token del túnel.
- Los fallos no controlados de `/video` y `/programar` se explican con un modelo barato de OpenRouter (`services/errorExplainer.js`): solo informa, no arregla. Al modelo nunca le llegan URLs, rutas, tokens ni datos del usuario. Si falla, se muestra el mensaje de siempre.
- `/video ver_juntos:True` añade el botón «🍿 Ver juntos» (`services/watchParty.js`); por defecto no hay botón. La sala avisa al bot por el túnel (`/watch/presence`) y el botón muestra cuántas personas hay. Un fallo de la sala nunca impide publicar el vídeo. El Worker `dc-downloader-watch` (`worker/watch*`) se publica con `node scripts/deploy-watch-worker.js` ([`docs/watch-party.md`](docs/watch-party.md)).
- Sin secretos en git (`.env`, cookies, tokens).
- En el VPS: reiniciar **solo** `dc-downloader` (PM2).
- Docs al día si cambia UX o arquitectura (`README` hub, `docs/*`, `USO`, `AGENTS`).
- Cambios mínimos; no refactors colaterales.

---

## Stack

Node.js ≥20, CommonJS, discord.js v14, yt-dlp, FFmpeg, PM2 app `dc-downloader`.
