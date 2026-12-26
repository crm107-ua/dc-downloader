/**
 * Test the "server off" flow from Discord without stopping the bot. Only the given user is
 * affected; everyone else keeps using the bot normally.
 *
 *   node scripts/simulate-offline.js on <discordUserId> [minutos]   # defecto 15, máx. 60
 *   node scripts/simulate-offline.js off <discordUserId>            # "vuelve el servidor": procesa lo guardado
 *   node scripts/simulate-offline.js status
 *
 * Reads INTERACTIONS_WORKER_URL and INTERACTIONS_SECRET from .env (run it on the VPS).
 * Cloudflare can take up to a minute to see the change from Discord's side.
 */
require('dotenv').config();

const workerUrl = String(process.env.INTERACTIONS_WORKER_URL || '').trim().replace(/\/+$/, '');
const secret = String(process.env.INTERACTIONS_SECRET || '').trim();

async function call(method, path) {
  const res = await fetch(`${workerUrl}${path}`, { method, headers: { authorization: `Bearer ${secret}` } });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function main() {
  const [action, userId, minutes] = process.argv.slice(2);
  if (!workerUrl || !secret) throw new Error('Faltan INTERACTIONS_WORKER_URL o INTERACTIONS_SECRET en .env');
  if (action === 'status') {
    const { users } = await call('GET', '/simulate');
    if (!users.length) console.log('Modo prueba inactivo.');
    for (const u of users) {
      console.log(`Usuario ${u.user}: modo prueba hasta ${new Date(u.expiration * 1000).toLocaleString('es-ES', { timeZone: 'Europe/Madrid' })}`);
    }
    const { items } = await call('GET', '/pending');
    console.log(`Peticiones guardadas: ${items.length}`);
    return;
  }
  if (!/^\d{1,25}$/.test(userId || '')) throw new Error('Uso: on|off <discordUserId> [minutos] · status');
  if (action === 'on') {
    const result = await call('PUT', `/simulate/${userId}?minutes=${Number(minutes) || 15}`);
    console.log(`Modo prueba activo ${result.minutes} min para ${userId}. Espera ~1 min y lanza /video o /programar en Discord.`);
    console.log(`Para "encender el servidor": node scripts/simulate-offline.js off ${userId}`);
    return;
  }
  if (action === 'off') {
    await call('DELETE', `/simulate/${userId}`);
    console.log('Modo prueba desactivado. El bot procesa ahora lo guardado (mira el canal y tus DM).');
    return;
  }
  throw new Error('Uso: on|off <discordUserId> [minutos] · status');
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
