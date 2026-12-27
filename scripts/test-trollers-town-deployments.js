'use strict';
const assert = require('node:assert/strict');
const {
  parseAssessment,
  fallbackAssessment,
  buildDeploymentEmbed,
  createTrollersTownDeploymentWatcher,
} = require('../src/services/trollersTownDeployments');

const assessment = parseAssessment('{"resumen":"Todo correcto","arquitectura":8.7,"rendimiento":9.1,"nota":"Bien"}');
assert.deepEqual(assessment, { summary: 'Todo correcto', architecture: 8.7, performance: 9.1, note: 'Bien' });
assert.equal(parseAssessment('sin json'), null);
const commits = Array.from({ length: 5 }, (_, i) => ({
  sha: `${String(i + 1).repeat(40)}`.slice(0, 40),
  title: `Cambio ${i + 1}`,
  author: 'Carlos',
  date: '2026-12-27T12:00:00Z',
  url: `https://github.com/crm107-ua/trollers-town/commit/${String(i + 1).repeat(40).slice(0, 40)}`,
  files: ['Builds/Paquetes/Trollers-Town-Web.zip'], additions: 2, deletions: 1,
}));
const embed = buildDeploymentEmbed({ deployedSha: commits[0].sha, commits, assessment: fallbackAssessment(commits), deployedAt: '2026-12-27T12:00:00Z' });
assert.equal(embed.fields.length, 5);
assert.match(embed.title, /despliegue confirmado/);
assert.match(embed.description, /Arquitectura/);

let sent = 0;
const state = new Map();
const io = {
  async readFile(file) { if (!state.has(file)) { const error = new Error('missing'); error.code = 'ENOENT'; throw error; } return state.get(file); },
  async writeFile(file, content) { state.set(file, content); },
  async mkdir() {},
  async rename(from, to) { state.set(to, state.get(from)); state.delete(from); },
};
const watcher = createTrollersTownDeploymentWatcher({
  client: { channels: { fetch: async () => ({ send: async () => { sent += 1; } }) } },
  config: { pollMs: 15000, stateFile: '/state.json', deployFile: '/deploy.commit', announceInitial: false, apiKey: '' },
  io,
  fetchImpl: async (url) => {
    if (url.includes('/commits?')) return { ok: true, json: async () => [{ sha: commits[0].sha, html_url: commits[0].url, commit: { message: commits[0].title, author: { name: commits[0].author, date: commits[0].date } } }] };
    return { ok: true, json: async () => ({ sha: commits[0].sha, html_url: commits[0].url, commit: { message: commits[0].title, author: { name: commits[0].author, date: commits[0].date } }, files: [] }) };
  },
  logger: { log() {}, error: assert.fail },
});
(async () => {
  await io.writeFile('/deploy.commit', `${commits[0].sha}\n`);
  await watcher.tick();
  assert.equal(sent, 0);
  await io.writeFile('/deploy.commit', `${commits[1].sha}\n`);
  await watcher.tick();
  assert.equal(sent, 1);
  await watcher.tick();
  assert.equal(sent, 1);
  console.log('trollers-town deployment notifier tests: ok');
})();
