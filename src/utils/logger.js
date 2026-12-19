/**
 * PM2 log format for every console line:
 *
 *   19/12/2026 12:45:11 CET | INFO  | req=1583526846635442297 user=carlos | [youtube] downloading (default)...
 *
 * Time is Europe/Madrid in Spanish order. `req`/`user` come from the request
 * context, so provider and compressor lines carry the job that produced them.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const util = require('node:util');

const TIME_ZONE = 'Europe/Madrid';
const CONSOLE_LEVELS = { debug: 'DEBUG', log: 'INFO', info: 'INFO', warn: 'WARN', error: 'ERROR' };
const STDERR_LEVELS = new Set(['WARN', 'ERROR']);
const INSTALLED = Symbol.for('dc-downloader.logger.installed');

const requestContext = new AsyncLocalStorage();
const timeParts = new Intl.DateTimeFormat('es-ES', {
  timeZone: TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'short',
});

/** `19/12/2026 12:45:11 CET` (CEST in summer). */
function formatTimestamp(date = new Date()) {
  const part = {};
  for (const { type, value } of timeParts.formatToParts(date)) part[type] = value;
  return `${part.day}/${part.month}/${part.year} ${part.hour}:${part.minute}:${part.second} ${part.timeZoneName}`;
}

function contextTag(context) {
  if (!context?.req) return '';
  return `req=${context.req}${context.user ? ` user=${context.user}` : ''} | `;
}

/** Prefix each line so multi-line errors stay attributable and greppable by date. */
function formatLines(level, text, context = requestContext.getStore(), date = new Date()) {
  const prefix = `${formatTimestamp(date)} | ${level.padEnd(5)} | ${contextTag(context)}`;
  return String(text)
    .split(/\r?\n/)
    .map((line) => prefix + line)
    .join('\n');
}

/** Output sinks; tests swap them to capture lines. */
const writers = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

function write(level, text, { stream, context } = {}) {
  const target = stream || (STDERR_LEVELS.has(level) ? 'stderr' : 'stdout');
  writers[target](formatLines(level, text, context === undefined ? requestContext.getStore() : context));
}

/** Route console.* through the formatter once per process. */
function installConsoleFormatting() {
  if (console[INSTALLED]) return;
  for (const [method, level] of Object.entries(CONSOLE_LEVELS)) {
    console[method] = (...args) => write(level, util.format(...args));
  }
  console[INSTALLED] = true;
}

/** Run fn with req/user attached to every log line it produces. */
function withRequestContext(context, fn) {
  return requestContext.run({ req: context.req, user: context.user || '' }, fn);
}

module.exports = {
  TIME_ZONE,
  formatTimestamp,
  formatLines,
  installConsoleFormatting,
  requestContext,
  withRequestContext,
  write,
  writers,
};
