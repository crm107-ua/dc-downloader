# Estructura del proyecto

```
dc-downloader/
├── .env.example
├── AGENTS.md                 # Guía operativa para agentes / IAs
├── CLAUDE.md                 # Entrada Claude Code → AGENTS + docs
├── USO.md                    # Uso rápido en Discord
├── README.md                 # Hub (índice a docs/)
├── assets/
│   └── dc-mark-v2.png · dc-logo.svg  # Marca del repo
├── ecosystem.config.js       # PM2
├── package.json
├── docs/
│   ├── architecture.md
│   ├── providers.md
│   ├── setup.md
│   ├── commands.md
│   ├── troubleshooting.md
│   ├── interactions.md       # Worker de Cloudflare con el servidor apagado
│   ├── watch-party.md        # «Ver juntos»: sala sincronizada con chat
│   └── structure.md          # este archivo
├── scripts/
│   ├── test-download.js       # Descargas reales por fixture (`heavy` = casos 4K/AV1)
│   ├── test-youtube-fallback.js
│   ├── test-video-dimensions.js
│   ├── test-scheduled-posts.js
│   ├── test-encode-guard.js   # Límite de tiempo y rescate de FFmpeg
│   ├── test-logging.js        # Formato de logs y líneas [audit]
│   ├── test-photo-posts.js    # Publicaciones de fotos de TikTok (imagen o MP4 con música)
│   ├── test-interactions.js   # Worker, receptor local, cola con el servidor apagado y túnel
│   ├── test-error-explainer.js  # Fallos controlados y explicación con IA (fetch simulado)
│   ├── test-watch-party.js    # Salas «Ver juntos», página y botón del bot
│   ├── deploy-watch-worker.js # Publica el Worker de «Ver juntos»
│   ├── deploy-interactions-worker.js  # Publica worker/interactions.mjs en Cloudflare
│   ├── simulate-offline.js    # Modo prueba: un usuario ve el bot «apagado» sin pararlo
│   ├── e2e-smoke.js
│   ├── ensure-bins.js
│   ├── verify-bins.js
│   └── slim-node-modules.js
├── worker/
│   ├── interactions.mjs      # Worker de Cloudflare (Interactions Endpoint)
│   ├── watch.mjs             # Worker «Ver juntos» (entrada)
│   ├── watch-room.mjs        # Salas (Durable Object), rutas y límites
│   └── watch-page.html       # Página de la sala
└── src/
    ├── index.js              # Entrada del bot
    ├── register-commands.js  # Slash commands por guild
    ├── config.js             # Env + validación URL
    ├── commands/
    │   ├── index.js           # Registro de comandos
    │   ├── programar.js
    │   ├── video.js
    │   └── help.js
    ├── providers/
    │   ├── contract.js
    │   ├── index.js          # Registry
    │   ├── formats.js
    │   └── x | reddit | youtube | tiktok | instagram | facebook | spotify
    ├── services/
    │   ├── scheduledPosts.js  # Publicaciones persistentes y recuperación
    │   ├── gifCatalog.js      # GIF de trabajos guardados con el formato anterior
    │   ├── uploadedMedia.js   # Preparación de adjuntos de Discord
    │   ├── downloader.js
    │   ├── compressor.js
    │   ├── r2Storage.js
    │   ├── jobQueue.js
    │   ├── tempCleanup.js
    │   ├── interactionsServer.js  # Receptor de lo que reenvía el Worker
    │   ├── pendingInteractions.js # Peticiones guardadas con el servidor apagado
    │   ├── tunnel.js          # cloudflared como proceso hijo
    │   ├── errorExplainer.js  # Explicación de fallos no controlados (OpenRouter)
    │   └── watchParty.js      # Sala «Ver juntos» y botón bajo el vídeo
    └── utils/
        ├── scheduleTime.js
        ├── publication.js
        ├── progress.js
        ├── bins.js
        ├── botAvailability.js
        ├── downloadError.js
        ├── logger.js          # Hora de Madrid, nivel y req/usuario en cada línea
        └── audit.js           # Línea [audit] por job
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
| ¿Dónde se escriben los logs de auditoría? | `src/utils/audit.js` · `src/utils/logger.js` |
