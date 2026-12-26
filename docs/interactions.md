# Comandos con el servidor apagado (Worker de Cloudflare)

Cuando el servidor está apagado, el bot no puede responder. Para que el usuario sepa qué pasa, Discord envía los comandos a un Worker de Cloudflare que siempre está encendido, en lugar de enviarlos a la conexión del bot.

- **Servidor encendido:** el Worker reenvía el comando al bot por un túnel. El bot responde como siempre.
- **Servidor apagado:** el Worker responde al usuario en privado. Guarda `/video` y `/programar` durante 24 h. El bot procesa lo guardado en cuanto vuelve.

---

## Flujo

```
Discord ──POST firmada──► Worker dc-downloader-interactions (workers.dev)
                            │  verifica la firma Ed25519 · responde PING
                            ▼
                          túnel dc-downloader (dc-bot.carlosrobles.es)
                            │  x-origin-secret + firma de Discord
                            ▼
                          bot: src/services/interactionsServer.js (127.0.0.1:8793)
                            │  client.actions.InteractionCreate.handle(raw)
                            ▼
                          handler normal de index.js → reply/defer por REST callback
```

1. El Worker verifica la firma de Discord. Responde a los PING él mismo.
2. Reenvía el cuerpo y las cabeceras de firma al bot, con el secreto compartido y un plazo de 2,3 s.
3. El bot comprueba el secreto, la firma y la hora de la firma (máximo 5 min de desfase). Mete la interacción en discord.js como si llegara por el Gateway, así que los comandos y los collectors (por ejemplo, el carrusel de Instagram) funcionan igual. El bot responde a Discord por el endpoint de callback. Después devuelve `{ acked }` al Worker cuando Discord ya tiene respuesta (`deferred`/`replied`) o cuando pasan 1,8 s.
4. Si el bot responde `acked: true`, el Worker devuelve `202` vacío, que es lo que exige Discord cuando la respuesta va por callback. Si responde `acked: false`, el Worker avisa al usuario de que vuelva a intentarlo.
5. El Worker trata el bot como apagado si el túnel no tiene conector (530), si devuelve 503 porque el bot se está apagando, si hay error de red o si vence el plazo. En ese caso:
   - **`/video` o `/programar` en un servidor:** guarda la interacción en KV `PENDING` (`p:<ms>:<id>`, TTL 24 h). Avisa al usuario y pide al bot `/drain` por si solo iba lento.
   - **Límites:** 3 peticiones por usuario y 50 en total.
   - **Otros comandos, componentes o DMs:** solo avisa de que el servidor está apagado.

## Al volver el servidor

Al conectar, el bot hace lo siguiente:

1. Abre el receptor local y arranca `cloudflared` como proceso hijo (`src/services/tunnel.js`). El token va en `TUNNEL_TOKEN`, en el entorno del proceso y nunca en los argumentos.
2. Lee `GET /pending` del Worker con `Authorization: Bearer <INTERACTIONS_SECRET>`.
3. Procesa cada petición por orden de llegada. La borra del Worker **antes** de ejecutarla, así que nunca se ejecuta dos veces.
4. Descarta las que ya se atendieron en directo. Sus ids están en `interactions-seen.json`, junto a `SCHEDULE_DIR`.

El token de una petición guardada ha caducado (dura 15 min). Por eso `pendingInteractions.makeReplayable` convierte las respuestas en mensajes:

- **Respuestas públicas** (`deferReply()`, `reply()`): van al canal original con el aviso `⏳ Petición de @usuario guardada el … mientras el servidor estaba apagado`.
- **Respuestas efímeras**: van por DM. Si el usuario tiene los DM cerrados, van al canal.
- **Hora de `/programar` y de `/video programar`**: se calcula desde la hora de la petición original (`interaction.createdTimestamp`). Si esa hora pasó durante el apagado, se publica al volver.

Cada petición procesada deja una línea `[audit] comando.reanudado` con la hora en que se guardó y el tiempo de espera.

Al recibir SIGINT o SIGTERM, el bot cierra el túnel y el receptor antes de vaciar la cola. Así, los comandos que lleguen mientras se apaga también se guardan.

---

## Configuración

`.env` del bot:

| Variable | Uso |
|----------|-----|
| `INTERACTIONS_SECRET` | Secreto compartido con el Worker (≥32 caracteres). Junto con `INTERACTIONS_WORKER_URL` activa el modo |
| `INTERACTIONS_WORKER_URL` | `https://dc-downloader-interactions.<subdominio>.workers.dev` |
| `INTERACTIONS_PORT` | Puerto local del receptor (defecto `8793`, solo `127.0.0.1`) |
| `CLOUDFLARED_TUNNEL_TOKEN` | Token del túnel `dc-downloader`. Vacío si el túnel lo gestiona otro proceso |
| `CLOUDFLARED_BIN` | Ruta de `cloudflared` (defecto: `PATH`) |

Recursos de Cloudflare (cuenta de `carlosrobles.es`):

| Recurso | Nombre |
|---------|--------|
| Worker | `dc-downloader-interactions` (código en `worker/interactions.mjs`) |
| KV | `dc-downloader-pending` (binding `PENDING`) |
| Túnel | `dc-downloader`, ingress `dc-bot.carlosrobles.es → http://127.0.0.1:8793` |
| DNS | `dc-bot.carlosrobles.es` CNAME al túnel, proxied |

Los túneles y Workers que ya existían (`server-casa`, `server-off`) no se tocan.

Para publicar el Worker tras un cambio, desde el VPS:

```bash
node scripts/deploy-interactions-worker.js
```

El script lee del `.env` `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_KV_NAMESPACE_ID`, `INTERACTIONS_ORIGIN_URL` (`https://dc-bot.carlosrobles.es`) e `INTERACTIONS_SECRET`. La clave pública la pide a Discord con el token del bot. El token de Cloudflare tiene permisos limitados: Workers Scripts, Workers KV Storage y Cloudflare Tunnel de la cuenta, y DNS de `carlosrobles.es`. Nunca entra en git.

En el `.env` local van solo las `CF_*` e `INTERACTIONS_ORIGIN_URL`. El secreto y el token del túnel quedan solo en el VPS: un bot local con ellos abriría otro conector del túnel y se quedaría con parte de los comandos de producción. Para publicar desde local, pasa `INTERACTIONS_SECRET` en el entorno.

## Activar y desactivar

En Discord, el modo se activa con la **Interactions Endpoint URL** de la aplicación: `https://dc-downloader-interactions.<subdominio>.workers.dev/interactions`. Se configura en el Developer Portal o con `PATCH /applications/@me` usando el token del bot. Discord la valida con un PING firmado. Mientras está activa, los comandos ya no llegan por el Gateway.

**Para volver al modo anterior en segundos:** deja vacía esa URL (`interactions_endpoint_url: ""`). El bot sigue conectado al Gateway y vuelve a recibir los comandos por ahí sin reiniciar.

Tests: `node --test scripts/test-interactions.js`.
