'use strict';
const assert = require('node:assert/strict');
const {
  buildDeploymentEmbed,
  createTrollersTownDeploymentWatcher,
  describeCommit,
  fetchDeployedCommit,
} = require('../src/services/trollersTownDeployments');

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const DEPLOYED_AT = new Date('2026-12-27T12:40:00Z');
const githubCommit = {
  sha: NEW,
  author: { login: 'limonro' },
  commit: { message: 'Mejora el clima\n\nAhora llueve.', author: { name: 'Otro' } },
  files: [
    { filename: 'Runtime/Clima.cs', patch: '+lluvia' },
    { filename: 'Builds/Web.zip', patch: '+oid' },
    { filename: 'docs/CLIMA.md', patch: '+doc' },
  ],
};
const ok = (body) => ({ ok: true, json: async () => body });
const answer = (content) => ok({ choices: [{ message: { content } }] });

function setup({ failWrite = false, failAi = false } = {}) {
  const files = new Map([['/deploy', NEW], ['/state', JSON.stringify({ lastAnnouncedSha: OLD })]]);
  const sent = [];
  const urls = [];
  const errors = [];
  const watcher = createTrollersTownDeploymentWatcher({
    client: { channels: { fetch: async () => ({ send: async (payload) => { sent.push(payload); } }) } },
    config: { stateFile: '/state', deployFile: '/deploy', apiKey: 'k' },
    io: {
      async readFile(file) {
        if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return files.get(file);
      },
      async stat() { return { mtime: DEPLOYED_AT }; },
      async mkdir() {},
      async writeFile(file, content) {
        if (failWrite) throw new Error('disco lleno');
        files.set(file, content);
      },
      async rename(from, to) { files.set(to, files.get(from)); files.delete(from); },
    },
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.includes('api.github.com')) return ok(githubCommit);
      return failAi ? { ok: false, status: 500 } : answer('Ahora llueve en el pueblo.');
    },
    logger: { log() {}, error: (line) => errors.push(line) },
  });
  return { watcher, files, sent, urls, errors };
}

(async () => {
  // One commit, plain text, real deployment time, no files or scores.
  let t = setup();
  await t.watcher.tick();
  await t.watcher.tick();
  assert.deepEqual(t.errors, []);
  assert.equal(t.sent.length, 1);
  assert.deepEqual(t.sent[0].allowedMentions, { parse: [] });
  const [embed] = t.sent[0].embeds;
  assert.match(embed.description, /^Ahora llueve en el pueblo\.\n\nPor \*\*limonro\*\* · 27\/12\/26, 13:40/);
  assert.equal(embed.fields, undefined);
  assert.doesNotMatch(embed.description, /Clima\.cs|Arquitectura|Rendimiento/);
  assert.equal(t.urls.filter((url) => url.includes('api.github.com')).length, 1);
  assert.equal(JSON.parse(t.files.get('/state')).lastAnnouncedSha, NEW);

  // First run without state only records the SHA.
  t = setup();
  t.files.delete('/state');
  await t.watcher.tick();
  assert.equal(t.sent.length, 0);
  assert.equal(JSON.parse(t.files.get('/state')).lastAnnouncedSha, NEW);

  // An unwritable state file must not repeat the notice.
  t = setup({ failWrite: true });
  await t.watcher.tick();
  await t.watcher.tick();
  assert.equal(t.sent.length, 1);

  // Without the model, the commit title is published.
  t = setup({ failAi: true });
  await t.watcher.tick();
  assert.match(t.sent[0].embeds[0].description, /^Mejora el clima\n/);

  // Evidence: docs first, no binaries. The author is not sent to the model.
  const commit = await fetchDeployedCommit({ deployedSha: NEW, fetchImpl: async () => ok(githubCommit) });
  assert.ok(commit.changes.startsWith('docs/CLIMA.md'));
  assert.doesNotMatch(commit.changes, /Web\.zip/);
  let request = '';
  const long = await describeCommit({
    apiKey: 'k', commit, fetchImpl: async (_url, options) => { request = options.body; return answer('Frase corta. '.repeat(100)); },
  });
  assert.doesNotMatch(request, /limonro/);
  assert.ok(long.text.length <= 400 && long.text.endsWith('.'));
  assert.ok(buildDeploymentEmbed({ commit, text: long.text, deployedAt: DEPLOYED_AT }).description.length < 4096);

  console.log('trollers-town deployment notifier tests: ok');
})().catch((error) => { console.error(error); process.exit(1); });
