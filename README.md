<p align="center">
  <img src="assets/dc-mark-v2.png" alt="DC Downloader" width="148" />
</p>

<h1 align="center">DC Downloader</h1>

<p align="center">
  Bot de Discord para descargar, comprimir y publicar clips<br/>
  de X · Reddit · YouTube · TikTok · Instagram · Facebook · Spotify
</p>

<p align="center">
  <a href="USO.md">Uso</a>
  ·
  <a href="docs/setup.md">Setup</a>
  ·
  <a href="docs/architecture.md">Arquitectura</a>
  ·
  <a href="docs/providers.md">Providers</a>
  ·
  <a href="docs/trollers-town-deployments.md">Despliegues Trollers Town</a>
  ·
  <a href="AGENTS.md">Agentes</a>
</p>

<p align="center">
  <sub>by Wanikoko</sub>
</p>

---

## Qué hace

Recibe `/video url`, resuelve el proveedor, encola el job, comprueba duración **antes** de bajar, descarga con **yt-dlp**, comprime con **FFmpeg** bajo el tope de Discord (o sube a **R2** si es largo) y publica en el canal.

La compresión conserva la resolución y la orientación de la fuente disponible. Cuando un vídeo no cabe como adjunto a esa resolución, puede entregarse por R2 si está configurado.
El modo `auto` intenta primero una sola pasada rápida y usa dos pasadas de respaldo cuando hace falta.

Con `ver_juntos:True`, el vídeo lleva un botón **🍿 Ver juntos**. Abre una página donde todos ven el vídeo sincronizado, con chat y reacciones en directo. Si alguien pausa, se pausa para todos. El botón muestra cuántas personas hay dentro. Ver [Ver juntos](docs/watch-party.md).

El bot también anuncia en el canal de Actualizaciones cada despliegue confirmado de Trollers Town. Consulta [Avisos de despliegue](docs/trollers-town-deployments.md) para configurar el canal, el archivo de estado y el modelo que redacta el texto.

Con `/video programar:HH:mm` se puede publicar más tarde. `/programar` requiere una hora y al menos un contenido. Puedes combinar texto, vídeo, imagen y un enlace de GIF. En `gif` puedes pegar un enlace directo a un `.gif` o la página del GIF en KLIPY, GIPHY o Tenor. El bot busca la URL del GIF en esas páginas. Al publicar, la tarjeta de autor con el texto aparece antes de los archivos y del enlace directo. El bot te confirma la fecha y la hora y recupera los envíos pendientes al volver a conectarse.

YouTube elige la resolución de la fuente según lo que cabe en la entrega. Por ejemplo, un vídeo de 4 min que va como adjunto de 10 MB se baja a 360p en H.264, no en 4K AV1. Así la compresión tarda segundos en vez de agotar el tiempo. Cada vídeo de YouTube se extrae una sola vez: la descarga reutiliza los metadatos. Ante un 403, «Sign in to confirm you're not a bot» o un fallo recuperable, el bot prueba otros formatos y clientes de extracción. Como último recurso, puede usar una [cuenta secundaria](docs/setup.md#ruta-de-youtube-con-cuenta) configurada en el servidor. La [guía de diagnóstico](docs/troubleshooting.md#youtube-403) incluye las pruebas y la versión de yt-dlp que usa producción.

FFmpeg mide su ritmo durante cada pasada. Si el encode no terminaría a tiempo, se repite una vez con un preset más rápido. Si eso tampoco basta, se cancela en segundos con un mensaje claro y la cola no se bloquea.

| | |
|---|---|
| Entrada | `/video` + `descripcion` · `spoiler` · `programar` · `/programar` para texto, vídeo e imagen o GIF |
| Duración | Pre-check (`MAX_DURATION_SECONDS`, 1800 s) |
| Adjunto | ≤ `MAX_FILE_SIZE_MB` (10 MB); >5 min → R2 |
| Cola | Un job activo; el resto espera |
| Acceso | Allowlist opcional por guild |

---

## Primeros pasos

```bash
cp .env.example .env   # token + client ID
npm install
npm run register
npm start
```

En Discord: `/video url:https://www.youtube.com/watch?v=…`

Guía corta → [`USO.md`](USO.md) · instalación completa → [`docs/setup.md`](docs/setup.md)

---

## Logs y auditoría

PM2 guarda cada línea con la hora de Madrid (`CET`/`CEST`) y el nivel. Las líneas que escribe un comando llevan su `req` (el ID de la interacción de Discord) y el usuario. Así se separan los jobs aunque estén en cola a la vez:

```
19/12/2026 13:18:58 CET | INFO  | req=1583218772473282592 user=ana | [compress] pass quality=auto attempt=1 pass=1/1 preset=veryfast elapsedMs=23051 budgetMs=328883 status=ok
```

Cada job escribe una línea `[audit]` al recibirse y otra al terminar, en formato `clave=valor`. Los textos con espacios van entre comillas. Si un job falla, la línea incluye todo lo que se sabía hasta ese momento:

```
19/12/2026 13:19:01 CET | INFO  | [audit] video.enviado req=1583218772473282592 usuario=ana usuario_id=123456789012345678 nombre=Ana servidor="Mi servidor" servidor_id=… canal=general canal_id=… proveedor=youtube url="https://www.youtube.com/watch?v=UbRHOt4EAoY" flags=ninguno duracion=3m55s fuente="640x360 h264 30fps 428kbps 11.99MB" salida="640x360 h264 30fps 356kbps 9.98MB" ratio=1.20x codificacion="x264 veryfast intento=1/4 pasadas=1 objetivo=340kbps(v244+a96) 23.1s" seleccion=res:360,fps:30,vcodec:avc,acodec:m4a entrega=adjunto tiempos="cola=0.0s metadatos=4.6s descarga=9.7s compresion=23.1s discord=2.4s total=39.8s" estado=ok
```

| Campo | Contenido |
|-------|-----------|
| `req` | ID de la interacción. Une todas las líneas del job, también las del log de errores |
| `usuario` · `usuario_id` · `nombre` | Quién lanzó el comando (usuario de Discord, ID y nombre visible en el servidor) |
| `servidor` · `canal` (+ `_id`) | Dónde se lanzó |
| `proveedor` · `url` · `origen` | Plataforma, enlace pedido y fuente real si cambia (Spotify → YouTube) |
| `flags` | Opciones activas: `descripcion`, `spoiler`, `programar:HH:mm`. En `/programar`: `hora`, `texto`, `video`, `imagen`, `gif`. Si no hay ninguna, `ninguno` |
| `duracion` | Duración del vídeo |
| `fuente` · `salida` | Resolución, códec, fps, bitrate y tamaño antes y después de comprimir |
| `ratio` | Tamaño de la fuente / tamaño de la salida |
| `codificacion` | Preset de x264, intento, pasadas, bitrate objetivo (vídeo + audio) y tiempo. `copia-sin-recodificar` si la fuente ya cabía; `rescate=` si hizo falta un preset más rápido; `x264-r2` en los vídeos para R2 |
| `seleccion` | Orden de formatos pasado a yt-dlp (`-S`) |
| `ruta` | Ruta que entregó el vídeo: `default`, `checked-formats`, `alternate-clients`, `account-cookies`, `innertube-<cliente>` o `frontend-<host>`. Cualquier valor distinto de `default` indica una recuperación |
| `entrega` | `adjunto` o `r2` |
| `tiempos` | Duración de cada etapa: `cola`, `metadatos`, `descarga`, `compresion`, `r2`, `discord` y `total` |
| `estado` | `ok`, `rechazado` o `error` |
| `etapa` · `error_codigo` · `error` | Solo en fallos: etapa, código (`ENCODE_TOO_SLOW`, `ETIMEDOUT`, código de salida…) y mensaje mostrado al usuario |
| `ver_juntos` | `si` cuando se creó la sala y el vídeo lleva el botón «🍿 Ver juntos». La petición aparece en `flags` |
| `explicacion` · `modelo_ia` · `ia_ms` | Solo en fallos no controlados: `ia` si el mensaje lo redactó el modelo ([Explicación de fallos](docs/architecture.md#explicación-de-fallos)) o `fallback` si se mostró el error limpio |

Eventos: `video.recibido` · `video.en_cola` · `video.enviado` · `video.programado` · `video.fallido` · `video.envio_fallido` · `video.rechazado` · `programar.recibido` · `programar.en_cola` · `programar.programado` · `programar.fallido` · `programar.rechazado` · `programado.publicado` · `programado.reintento` · `comando.denegado` · `comando.no_disponible`.

Si un job falla, el log de errores recibe también `[video] fallido etapa=… detalle: …` (o `[programar] …`) con el mismo `req` y la causa técnica. En las URL firmadas (CDN de YouTube, adjuntos de Discord) los parámetros se sustituyen por `?…`.

```bash
grep '\[audit\]' ~/.pm2/logs/dc-downloader-out.log | tail -20       # últimos jobs
grep '\[audit\].*estado=error' ~/.pm2/logs/dc-downloader-out.log    # fallos
grep 'req=1583218772473282592' ~/.pm2/logs/dc-downloader-*.log      # un job completo
grep '\[audit\].* usuario=ana ' ~/.pm2/logs/dc-downloader-out.log    # un usuario
grep '\[audit\].* ruta=' ~/.pm2/logs/dc-downloader-out.log | grep -v ' ruta=default '   # recuperaciones
```

---

## Documentación

| Documento | Contenido |
|-----------|-----------|
| [`USO.md`](USO.md) | Comandos y límites para usuarios |
| [`docs/commands.md`](docs/commands.md) | Opciones de `/video`, Spotify, carrusel |
| [`docs/architecture.md`](docs/architecture.md) | Capas, flujo, cola, R2 |
| [`docs/providers.md`](docs/providers.md) | Contrato y plataformas |
| [`docs/setup.md`](docs/setup.md) | Env, allowlist, PM2, tests |
| [`docs/troubleshooting.md`](docs/troubleshooting.md) | Síntomas frecuentes |
| [`docs/interactions.md`](docs/interactions.md) | Worker de Cloudflare: aviso y cola con el servidor apagado; cómo actualizarlo |
| [`docs/watch-party.md`](docs/watch-party.md) | «Ver juntos»: sala sincronizada con chat; cómo actualizar su Worker |
| [`docs/structure.md`](docs/structure.md) | Árbol del repo |
| [`AGENTS.md`](AGENTS.md) · [`CLAUDE.md`](CLAUDE.md) | Guías para agentes / IAs |

---

## Extender

Nuevo sitio = un módulo en `src/providers/` + una línea en el registry.  
Detalle → [`docs/providers.md`](docs/providers.md)

---

<p align="center">
  <sub>by Wanikoko</sub>
</p>
