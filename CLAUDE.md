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
- `auto` prueba una pasada rápida antes del respaldo de dos pasadas. Los logs de vídeo incluyen tiempos de cola, proceso y envío.
- `/video` y `/programar` usan `auto`. Guarda los envíos programados en `SCHEDULE_DIR`, fuera del barrido de temporales. Al entregarlos, envía primero la tarjeta de autor y guarda su estado antes de enviar los adjuntos o enlaces.
- En `/programar`, valida el tope de vídeo de galería antes de descargar, borra el original después de comprimir y retira los adjuntos preparados tras el envío.
- En `/programar`, la opción `gif` solo admite enlaces HTTPS a un `.gif` o de KLIPY, GIPHY o Tenor. Conserva el enlace en el contenido de la publicación.
- Sin secretos en git (`.env`, cookies, tokens).
- En el VPS: reiniciar **solo** `dc-downloader` (PM2).
- Docs al día si cambia UX o arquitectura (`README` hub, `docs/*`, `USO`, `AGENTS`).
- Cambios mínimos; no refactors colaterales.

---

## Stack

Node.js ≥20, CommonJS, discord.js v14, yt-dlp, FFmpeg, PM2 app `dc-downloader`.
