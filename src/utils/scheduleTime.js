const TIME_ZONE = 'Europe/Madrid';
const DAY = 24 * 60 * 60 * 1000;
const madrid = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const display = new Intl.DateTimeFormat('es-ES', {
  timeZone: TIME_ZONE, dateStyle: 'short', timeStyle: 'short',
});

function wallClock(epoch) {
  const parts = Object.fromEntries(madrid.formatToParts(epoch).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

function nextMadridTime(value, now = Date.now()) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new Error('Introduce una hora válida en formato HH:mm, por ejemplo 20:30.');
  const currentWallClock = wallClock(now);
  const today = Math.floor(currentWallClock / DAY) * DAY;
  const desired = (Number(match[1]) * 60 + Number(match[2])) * 60000;

  for (const date of [today, today + DAY]) {
    const target = date + desired;
    // Sample the offsets on both sides of any change in Madrid's clock.
    const samples = [target - DAY, target + DAY];
    const matches = samples.map((sample) => target - (wallClock(sample) - sample))
      .filter((epoch) => wallClock(epoch) === target)
      .sort((a, b) => a - b);
    const next = matches.find((epoch) => epoch > now);
    if (next != null) return next;
    if (!matches.length && target > currentWallClock) {
      throw new Error('Esa hora no existe por el cambio de hora en España. Elige otra hora.');
    }
  }
  throw new Error('No se pudo calcular la próxima hora de envío.');
}

function scheduleConfirmation(dueAt) {
  return `Guardado para el **${display.format(dueAt)}** (hora de Madrid) en este canal.`;
}

module.exports = { nextMadridTime, scheduleConfirmation };
