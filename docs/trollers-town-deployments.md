# Avisos de despliegue de Trollers Town

`dc-downloader` observa el archivo `deployed.commit` que escribe el despliegue de Trollers Town después de verificar el paquete WebGL, reiniciar PM2 y comprobar `/health`.

Cuando aparece un SHA nuevo, consulta solo ese commit de `crm107-ua/trollers-town` y publica un embed breve en el canal de Actualizaciones:

- la versión del juego (`bundleVersion` de `ProjectSettings.asset` en ese commit), que solo cambia cuando se sube en Unity;
- un resumen y de tres a cinco cambios concretos, sin emojis;
- una nota de arquitectura y otra de funcionalidad, con su motivo, y una sugerencia de mejora;
- el autor, la hora del despliegue (la de modificación de `deployed.commit`) y un enlace a los cambios.

Los nombres que se muestran en lugar del usuario de GitHub están en `AUTHOR_NAMES` (`src/services/trollersTownDeployments.js`).

El texto y las notas los redacta OpenRouter con el mismo modelo económico del explicador de errores, `deepseek/deepseek-v4.1-flash-1214`. Recibe el mensaje del commit y hasta 60.000 caracteres de sus cambios de código y documentación, sin el autor. En una segunda pasada comprueba su propio texto contra el código y corrige lo que no se sostiene. Las notas son orientativas: el modelo lee el código, no lo ejecuta. Si no da una nota válida, se omite. Tampoco hay notas ni mejora si el commit no cambia código; si solo lleva binarios, se publica el título. Si no responde, se publica el título del commit.

El estado anti-duplicados se guarda fuera del repositorio en `~/.dc-downloader/trollers-town-deploy-notification.json`. La primera lectura se fija de forma silenciosa. Los siguientes cambios solo se anuncian después de que el script de despliegue haya escrito el SHA nuevo.

Variables principales en `.env`

- `TROLLERS_TOWN_DEPLOY_NOTIFY` activa o desactiva el observador.
- `TROLLERS_TOWN_UPDATES_CHANNEL_ID` selecciona el canal de Discord.
- `TROLLERS_TOWN_REPOSITORY` indica el repositorio de GitHub.
- `TROLLERS_TOWN_DEPLOY_FILE` apunta al SHA confirmado por el VPS.
- `TROLLERS_TOWN_DEPLOY_STATE_FILE` cambia el archivo anti-duplicados.
- `TROLLERS_TOWN_DEPLOY_NOTIFY_POLL_MS` define el intervalo de comprobación.
- `TROLLERS_TOWN_DEPLOY_NOTIFY_INITIAL=1` permite anunciar también el SHA que exista al arrancar.

El bot necesita permiso `View Channel`, `Send Messages` y `Embed Links` en el canal configurado. El mensaje usa `allowedMentions.parse=[]` y no procesa texto generado como menciones.
