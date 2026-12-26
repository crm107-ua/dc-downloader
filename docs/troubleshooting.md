# Solución de problemas

| Síntoma | Qué revisar |
|---------|-------------|
| Bot no responde | Allowlist activa; token; `pm2 logs dc-downloader`; `BOT_OFFLINE` |
| «Servidor apagado…» | `BOT_OFFLINE=1` / mantenimiento, o drain tras `pm2 stop` |
| «🔴 Servidor apagado.» | Lo responde el Worker: el túnel no tiene conector o el bot no contestó en 2,3 s. Mira `[tunnel]` e `[interactions]` en `pm2 logs dc-downloader`. Ver [Interacciones](interactions.md) |
| DM «No pude publicar tu `/video` guardado en #canal» | El bot no tiene acceso o permiso de escritura en ese canal. Revisa sus permisos |
| Una petición guardada no se procesó | `[pending]` en los logs al arrancar; `INTERACTIONS_WORKER_URL`/`INTERACTIONS_SECRET`; caduca a las 24 h |
| Solo a ti te sale «servidor apagado» | Modo de prueba activo: `node scripts/simulate-offline.js status` / `off <id>` |
| Volver al modo sin Worker | Deja vacía la Interactions Endpoint URL de la app en Discord ([detalles](interactions.md#activar-y-desactivar)) |
| Un error no controlado sale en texto técnico | Sin `OPENROUTER_API_KEY`, o el modelo no respondió: busca `[explicacion]` y `explicacion=fallback` en `pm2 logs dc-downloader`. Ver [Explicación de fallos](architecture.md#explicación-de-fallos) |
| Un vídeo sale sin el botón «🍿 Ver juntos» | Solo aparece con `ver_juntos:True`. Si se pidió: `[watch]` en `pm2 logs dc-downloader`; `WATCH_PARTY_URL`/`WATCH_PARTY_SECRET`. Ver [Ver juntos › Diagnóstico](watch-party.md#diagnóstico) |
| «Plataforma no soportada» | Host no registrado; tipografía del enlace |
| Reddit/X pedían auth | Preferir fallbacks del provider; cookies solo si hace falta en el VPS |
| Reddit **sin audio** | Debe usarse DASH/HLS (vídeo+audio); CMAF suele ser vídeo solo — ver `providers/reddit.js` |
| TikTok / Instagram fallan | `yt-dlp -U`; TikTok necesita `curl_cffi`; IG/TikTok tienen fallback sin cookies |
| «El archivo descargado no contiene una pista de vídeo válida» con TikTok | Suele ser una publicación de fotos (`/photo/`): su `play` es solo la música. `tiktok.js` devuelve `images` en ese caso; comprueba que tikwm sigue enviando ese campo con `npm run test:download -- tiktok-photo`. |
| Vídeo IG congelado (audio sí) | Salida H.264 progressive; compressor no hace `-c copy` de VP9/AV1 |
| YouTube 403 / error del solucionador de firmas | [Verificar el ejecutable y probar ambos casos de regresión](#youtube-403) |
| «Sign in to confirm you're not a bot» en `[youtube]` | YouTube restringe la IP del servidor. El job sigue por las rutas alternativas; `ruta` en `[audit]` indica cuál entregó el vídeo. Si todas fallan, configura la [ruta con cuenta](setup.md#ruta-de-youtube-con-cuenta). No lances pruebas masivas contra YouTube desde el VPS: aumentan la restricción. |
| Spotify ~30 s | Preview rechazado a propósito; buscar MV de duración ≈ track |
| Spoiler no tapa | Debe ser `attachment.setSpoiler(true)`, no `{ spoiler: true }` en el ctor |
| Barra «En cola» | Normal: otro `/video` activo |
| Un vídeo tarda demasiado | El campo `tiempos` de su línea `[audit]` indica la etapa. `[compress] pass` muestra el preset, `elapsedMs`, `budgetMs` y `projectedMs` de cada pasada. |
| «El vídeo es demasiado pesado para comprimirlo a tiempo…» (`ENCODE_TOO_SLOW`) | La fuente no se puede recodificar en el VPS dentro del presupuesto, ni con `ultrafast`. Mira `fuente` y `seleccion` en `[audit]`: si es 4K/AV1, el provider debe pedir una variante menor con `formatSort(budget)`. Ver [Límite de tiempo de FFmpeg](architecture.md#límite-de-tiempo-de-ffmpeg). |
| `[compress] pass … status=timeout` | Una pasada llegó a su tope sin que el control de ritmo la cortara antes, por ejemplo por una carga externa en el VPS. Se trata igual que una pasada lenta: un rescate rápido o `ENCODE_TOO_SLOW`, nunca presets más lentos. Revisa `top` y el campo `tiempos`. |
| Localizar un fallo de un usuario | `grep '\[audit\].* usuario=<nombre> ' ~/.pm2/logs/dc-downloader-out.log`, y después `grep 'req=<req>' ~/.pm2/logs/dc-downloader-*.log` para ver el job completo y la causa. |
| Comandos duplicados o viejos | `npm run register` / reinicio PM2 (no registrar globales) |
| Adjunto > límite Discord | `MAX_FILE_SIZE_MB` no debe superar el límite real del servidor |
| «El adjunto de Discord no es válido» en `/programar` | Revisa `[upload]` en los logs de `dc-downloader`. El bot admite las rutas de adjuntos normales y temporales de la CDN de Discord. |
| Publicación pendiente al volver el VPS | Verifica que PM2 restableció `dc-downloader`, el reloj está sincronizado y el bot puede enviar en el canal. Revisa `[schedule]` y el directorio `SCHEDULE_DIR`. |
| El vídeo tiene menos resolución que en la plataforma | Comparar la fuente descargada y la salida con `ffprobe`. El encode conserva la resolución de la variante disponible al bot. |

---

## YouTube 403

En el VPS, comprueba el ejecutable que usa PM2. El yt-dlp del sistema puede tener una versión distinta.

```bash
./bin/yt-dlp --version
node --version
npm run test:download -- youtube-403
pm2 logs dc-downloader --lines 80 --nostream
```

Los registros indican si fallaron los metadatos o la descarga y qué perfil se usó. Si aparecen errores de firma o del reproductor, verifica primero yt-dlp y EJS. La versión `2026.12.06` corrigió el fallo reproducido con `Jao12OGf_1k` y `T48hvfMi3tg`. El caso de radio dura 303 segundos y la prueba requiere R2 con el umbral habitual de 300 segundos. [Cambios de yt-dlp 2026.12.06](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.06)

## Ver también

- [Setup / PM2](setup.md)
- [Proveedores](providers.md)
- [Arquitectura](architecture.md)
