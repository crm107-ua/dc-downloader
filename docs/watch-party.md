# Ver juntos

Con `/video … ver_juntos:True`, el vídeo publicado lleva un botón **🍿 Ver juntos**. Sin esa opción, o con `False`, no hay botón. El botón abre `https://ver.trollers.es/w/<sala>`, una página donde todos ven el vídeo a la vez:

- Cualquiera puede reproducir, pausar o saltar, y el cambio llega a todos con un aviso («Ana ha pausado en 3:12»).
- Tiene chat con selector de emojis, avatares y reacciones que flotan sobre el vídeo.
- Quien entra tarde aparece en el punto exacto y ve el historial del chat.
- Mientras haya alguien en la sala, el botón de Discord muestra cuántas personas hay («🍿 Ver juntos · 3 viendo»). Cuando no queda nadie vuelve a «🍿 Ver juntos», y al caducar la sala el botón desaparece.
- Funciona en móvil y en escritorio. En el móvil, el chat se amplía tocando o deslizando su cabecera, o al empezar a escribir: el vídeo se encoge arriba y sigue sincronizado. Al dejar de escribir vuelve a su tamaño.
- Atajos de teclado: espacio, ←/→ 5 s (botones de ±10 s), M para silenciar, F para pantalla completa y Enter o C para ir al chat.

Cada sala dura 24 h. Si el vídeo es un adjunto de Discord, dura menos cuando su enlace firmado caduca antes. Todo corre en el plan gratuito de Cloudflare.

---

## Flujo

```
/video ─► channel.send(vídeo) ─► offerWatchParty (src/services/watchParty.js)
                                   │ POST WATCH_PARTY_API_URL/rooms  (Bearer WATCH_PARTY_SECRET)
                                   ▼
                                 Worker dc-downloader-watch (workers.dev · ver.trollers.es)
                                   │ crea el Durable Object WatchRoom de la sala
                                   ▼
                                 message.edit → botón de enlace «🍿 Ver juntos»

navegador ─► GET /w/<id>     página (watch-page.html) con los datos de la sala
          └► GET /w/<id>/ws  WebSocket a la sala: estado, chat, reacciones, presencia
```

1. Después de enviar el vídeo, el bot pide una sala con la URL que se reproducirá: el adjunto de Discord o el MP4 público de R2 en los vídeos largos. Le pasa también el título, el proveedor, quién lo pidió, el enlace original, la duración y el spoiler.
2. El Worker crea la sala en un Durable Object (`WatchRoom`, almacenamiento SQLite) y programa su borrado al caducar. Devuelve el enlace con su dominio público (`PUBLIC_URL`), aunque la sala se haya creado por workers.dev.
3. El bot edita el mensaje y añade el botón. Si algo falla (sin configuración, timeout, error HTTP, permisos), el vídeo queda publicado sin botón y el log muestra `[watch] la sala no se creó (…)`.

### Contador de personas en el botón

```
sala (Durable Object) ──POST {room, channelId, messageId, viewers, expired}──► NOTIFY_URL
                         Bearer WATCH_PARTY_SECRET          (dc-bot.carlosrobles.es/watch/presence, túnel)
                                                              ▼
                         bot: interactionsServer → createPresenceUpdater → message.edit(botón)
```

- La sala guarda el canal y el mensaje del botón (`notify`). La página nunca los recibe.
- Solo avisa cuando cambia el número de personas, y al caducar (`expired: true`). Cuenta como fuera a quien ya se está yendo, aunque la plataforma aún liste su socket: si dos personas salen a la vez, el botón llega a 0.
- Cada aviso lleva un número creciente (`seq`). El bot descarta los que llegan después de uno más nuevo de la misma sala.
- El bot agrupa los avisos de un mismo mensaje durante 1,5 s y solo edita si el número cambió, así se respeta el límite de ediciones de Discord. Al caducar la sala quita el botón.
- Si el bot está apagado, el aviso se pierde y la etiqueta se pone al día con el siguiente cambio. La sala sigue funcionando igual.
- La ruta `/watch/presence` solo acepta `Authorization: Bearer WATCH_PARTY_SECRET`. El bot ignora avisos mal formados o de servidores fuera de la allowlist.

### Sincronización

- La sala guarda `{ playing, position, at }` con la hora del servidor. La posición actual es `position + (ahora − at)` mientras se reproduce.
- Cada navegador estima el desfase de su reloj con pings cada 10 s y se queda con la muestra de menor latencia.
- Para corregir la deriva, el navegador cambia la velocidad a 0,94 o 1,06 cuando se separa más de 0,12 s, y salta si se separa más de 1,2 s. En las pruebas, la diferencia entre navegadores quedó por debajo de 0,15 s.
- Los controles son propios: solo un clic o una tecla envía cambios. Si el navegador bloquea la reproducción automática, aparece «Toca para unirte a la reproducción».
- Si se va la última persona, la sala se pausa donde estaba.

### Página y librerías

Diseño propio (tema oscuro, acento amarillo palomita) sobre librerías con versión fija servidas por jsDelivr:

| Librería | Para qué | Carga |
|----------|----------|-------|
| Geist y Geist Mono (`@fontsource-variable`) | Tipografía; tiempos y horas en monoespaciada | `<link>` con SRI |
| Phosphor Icons (`@phosphor-icons/web`, regular y fill) | Iconos | `<link>` con SRI |
| DiceBear (`@dicebear/core` + `notionists-neutral`) | Avatares dibujados en el navegador a partir del nombre; ningún nombre sale de la página | `import()` al cargar |
| emoji-picker-element (+ datos en español) | Selector de emojis del chat | `import()` la primera vez que se abre |

Si una librería no carga, la sala sigue funcionando: los avatares quedan con las iniciales y el botón de emojis muestra un aviso. Para cambiar de versión, actualiza la URL y su `integrity` (`openssl dgst -sha384 -binary archivo | openssl base64 -A`); el test exige versión fija y SRI.

### Límites

- 50 conexiones por sala.
- Chat: 300 caracteres por mensaje y 80 mensajes de historial. Por conexión se permiten 5 mensajes seguidos y luego 1 por segundo.
- Controles: 6 seguidos, luego 2 por segundo. Reacciones: 10 seguidas, luego 4 por segundo. Solo se admiten las 6 de la barra.
- Mensajes WebSocket de 2 KB como máximo.

### Seguridad

- El id de cada sala son 128 bits aleatorios: solo entra quien tiene el enlace.
- Solo el bot crea salas, con `WATCH_PARTY_SECRET`. Se compara en tiempo constante.
- CSP de la página: scripts solo con nonce o desde `https://cdn.jsdelivr.net` (versiones fijas), sin `unsafe-inline` ni `eval`. Los estilos admiten inline porque el selector de emojis da estilo a su shadow DOM así. Los datos de la sala van escapados, y el chat y los nombres se pintan como texto, nunca como HTML.
- El WebSocket rechaza otros orígenes. La página envía `Referrer-Policy: no-referrer` y `X-Robots-Tag: noindex`.
- Los logs no incluyen la URL de la sala ni la del vídeo.

---

## Archivos

| Archivo | Qué hace |
|---------|----------|
| `worker/watch.mjs` | Entrada del Worker |
| `worker/watch-room.mjs` | Rutas, sala (`WatchRoom`), validación y límites |
| `worker/watch-page.html` | Página: diseño, reproductor, sincronización, chat y reacciones |
| `src/services/watchParty.js` | Bot: crea la sala y añade el botón (`offerWatchParty`) |
| `scripts/deploy-watch-worker.js` | Publica el Worker |
| `scripts/test-watch-party.js` | Tests de la sala, la página y el servicio del bot |

## Configuración

| Variable | Dónde | Qué es |
|----------|-------|--------|
| `WATCH_PARTY_URL` | `.env` del bot | Dirección pública del botón: `https://ver.trollers.es`. Vacía: sin botón |
| `WATCH_PARTY_API_URL` | `.env` del bot (opcional) | Dónde crea el bot las salas. Por defecto, `WATCH_PARTY_URL`. En producción es `https://dc-downloader-watch.caromamusic.workers.dev`, porque la zona `trollers.es` reta a los clientes que no son navegadores (403 «Just a moment…») |
| `WATCH_PARTY_SECRET` | `.env` del bot y secreto del Worker | 32 caracteres o más. El mismo valor en los dos sitios |
| `WATCH_PARTY_HOSTNAME` · `CF_ZONE_ID` | `.env` (solo para publicar) | Dominio propio del Worker (`ver.trollers.es`) y la zona de `trollers.es`. Al publicar se retira cualquier otro dominio propio del Worker y se fija `PUBLIC_URL` |
| `WATCH_PARTY_NOTIFY_URL` | `.env` (solo para publicar, opcional) | Dónde avisa la sala del número de personas. Por defecto, `INTERACTIONS_ORIGIN_URL` + `/watch/presence` |
| `CF_API_TOKEN` · `CF_ACCOUNT_ID` | `.env` (solo para publicar) | Token con permisos de Workers Scripts |

## Actualizar el Worker

El Worker se despliega aparte. Reiniciar `dc-downloader` no lo actualiza.

1. Cambia `worker/watch*.{mjs,html}` y cubre el cambio en `scripts/test-watch-party.js`.
2. `node --test scripts/test-watch-party.js`.
3. Copia `worker/` al VPS y ejecuta allí `node scripts/deploy-watch-worker.js`.
4. Comprueba que `https://dc-downloader-watch.caromamusic.workers.dev/w/AAAAAAAAAAAAAAAAAAAAAA` devuelve 404 con la página «Esta sala ya no está disponible» y que `POST /rooms` sin secreto devuelve 401. En `ver.trollers.es` el navegador puede ver antes el reto de Cloudflare de la zona.

La primera publicación crea el Durable Object (migración `v1`). Las siguientes conservan las salas abiertas. Si cambias el formato de los mensajes, las páginas ya abiertas siguen con el código anterior hasta que se recargan: acepta los dos formatos durante un tiempo.

**Desactivar:** deja vacía `WATCH_PARTY_URL` en el `.env` del VPS y reinicia `dc-downloader`. Los vídeos nuevos salen sin botón aunque se pida `ver_juntos:True`.

## Diagnóstico

| Síntoma | Qué revisar |
|---------|-------------|
| El botón no muestra cuántas personas hay | Solo las salas creadas desde que existe el contador lo actualizan; para una sala antigua, pide el vídeo otra vez. Busca `[watch] botón actualizado` en los logs. Que el Worker tenga `NOTIFY_URL` (lo imprime `deploy-watch-worker.js`) y que el túnel esté conectado |
| `[watch] la sala no se creó (HTTP 403)` | La zona del dominio público reta al bot. Pon `WATCH_PARTY_API_URL` con la dirección workers.dev |
| El vídeo sale sin botón | ¿Se pidió `ver_juntos:True`? |
| El vídeo sale sin botón con `ver_juntos:True` | `[watch]` en `pm2 logs dc-downloader`. `WATCH_PARTY_URL`/`WATCH_PARTY_SECRET` en el `.env`. Que el secreto coincida con el del Worker (si no, el log muestra `HTTP 401`) |
| «No se puede cargar el vídeo» | El enlace del adjunto de Discord caducó o R2 borró el archivo por el límite de almacenamiento |
| «Esta sala ya no está disponible» | Pasaron 24 h, o el enlace del adjunto caducó antes |
| «Toca para unirte a la reproducción» | El navegador bloqueó la reproducción automática. Un toque basta |
