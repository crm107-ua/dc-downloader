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

Credenciales para publicar el Worker (en el `.env`):

| Variable | Local | VPS | Uso |
|----------|:-----:|:---:|-----|
| `CF_API_TOKEN` | ✅ | ✅ | Token limitado de Cloudflare: Workers Scripts, Workers KV Storage y Cloudflare Tunnel de la cuenta, y DNS de `carlosrobles.es`. Nunca en git |
| `CF_ACCOUNT_ID` / `CF_KV_NAMESPACE_ID` | ✅ | ✅ | Cuenta y namespace `dc-downloader-pending` |
| `INTERACTIONS_ORIGIN_URL` | ✅ | ✅ | `https://dc-bot.carlosrobles.es` (el túnel) |
| `INTERACTIONS_SECRET` | ❌ | ✅ | Secreto compartido con el Worker |
| `INTERACTIONS_WORKER_URL` / `CLOUDFLARED_TUNNEL_TOKEN` | ❌ | ✅ | Activan el receptor y el túnel |

En local **no** van el secreto, la URL del Worker ni el token del túnel. Un bot local con ellos abriría otro conector del túnel `dc-downloader`, y Cloudflare le mandaría parte de los comandos de producción.

---

## Actualizar el Worker

El Worker **no** se actualiza al desplegar el bot ni al reiniciar `dc-downloader`. Publicar el Worker tampoco reinicia el bot. Son dos despliegues independientes.

| Cambias… | Despliegue |
|----------|------------|
| `src/**` (receptor, cola, túnel, comandos) | Copia el código al VPS y `pm2 restart dc-downloader --update-env` |
| `worker/interactions.mjs` (mensajes, límites, plazos, cola) | Copia `worker/` y el script al VPS y ejecuta `node scripts/deploy-interactions-worker.js` |
| El contrato entre los dos (rutas, cabeceras, `{ acked }`, formato de la cola) | Los dos, en un orden en que el que se publica primero acepte el formato viejo y el nuevo |

Contrato actual entre el Worker y el bot (ver los dos archivos):

- `POST /interactions` al bot: cuerpo original de Discord, `x-signature-ed25519`, `x-signature-timestamp` y `x-origin-secret`. El bot responde `200 { acked }`, `503` si se está apagando o `401` si falla la autenticación.
- `POST /drain` al bot: `x-origin-secret`, responde `202`.
- `GET /pending` y `DELETE /pending/<clave>` al Worker: `Authorization: Bearer <INTERACTIONS_SECRET>`. Las claves son `p:<ms>:<id>` y los valores `{ queuedAt, interaction }`.

Pasos para publicar un cambio del Worker:

1. Edita `worker/interactions.mjs` y cubre el cambio en `scripts/test-interactions.js`.
2. `node --test scripts/test-interactions.js` en local. El test carga el mismo archivo que se publica.
3. Commit y push. Después copia al VPS `worker/` y `scripts/deploy-interactions-worker.js` (tarball de `HEAD`, igual que el resto del despliegue).
4. En `/var/www/html/dc-downloader`:

   ```bash
   node scripts/deploy-interactions-worker.js
   ```

   El script lee del `.env` `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_KV_NAMESPACE_ID`, `INTERACTIONS_ORIGIN_URL` e `INTERACTIONS_SECRET`. Pide la clave pública a Discord con `DISCORD_BOT_TOKEN`. Imprime el `etag` publicado; si es igual al anterior, el código no cambió. Desde local funciona igual si pasas `INTERACTIONS_SECRET` en el entorno.
5. Comprueba:
   - Una petición sin firma a `$INTERACTIONS_WORKER_URL/interactions` devuelve `401`.
   - `GET $INTERACTIONS_WORKER_URL/pending` con `Authorization: Bearer $INTERACTIONS_SECRET` devuelve `200 {"items":[…]}`.
   - El siguiente comando real deja su `[audit]` en `pm2 logs dc-downloader`.
6. Si algo falla, vuelve a la versión anterior de una de estas formas:
   - En el panel de Cloudflare: Workers → `dc-downloader-interactions` → Deployments → Rollback.
   - Copia el `worker/interactions.mjs` del commit anterior al VPS y repite el paso 4.
   - Mientras tanto, si los comandos no funcionan, [desactiva el modo](#activar-y-desactivar).

No publiques nunca encima de `server-off` ni toques el túnel `server-casa`. El nombre del Worker lo fija el script (`WORKER_NAME`, defecto `dc-downloader-interactions`).

## Activar y desactivar

En Discord, el modo se activa con la **Interactions Endpoint URL** de la aplicación: `https://dc-downloader-interactions.<subdominio>.workers.dev/interactions`. Se configura en el Developer Portal o con `PATCH /applications/@me` usando el token del bot. Discord la valida con un PING firmado. Mientras está activa, los comandos ya no llegan por el Gateway.

**Para volver al modo anterior en segundos:** deja vacía esa URL (`interactions_endpoint_url: ""`). El bot sigue conectado al Gateway y vuelve a recibir los comandos por ahí sin reiniciar.

Tests: `node --test scripts/test-interactions.js`.
