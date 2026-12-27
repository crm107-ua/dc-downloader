# Avisos de despliegue de Trollers Town

`dc-downloader` observa el archivo `deployed.commit` que escribe el despliegue de Trollers Town después de verificar el paquete WebGL, reiniciar PM2 y comprobar `/health`.

Cuando aparece un SHA nuevo, consulta los cinco commits más recientes de `crm107-ua/trollers-town`, recoge título, autor, hora, estadísticas y ficheros, y publica un embed en el canal de Actualizaciones. La valoración de arquitectura y rendimiento la redacta OpenRouter con el mismo modelo económico usado por el explicador de errores, `deepseek/deepseek-v4.1-flash-1214`. Si OpenRouter no responde, se publica una evaluación determinista de respaldo y el despliegue no se pierde.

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
