'use strict';
const assert = require('node:assert/strict');
const {
  buildDeploymentEmbed,
  createTrollersTownDeploymentWatcher,
  describeCommit,
  fetchRelease,
} = require('../src/services/trollersTownDeployments');

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const DEPLOYED_AT = new Date('2026-12-27T12:40:00Z');
const githubCommit = {
  sha: NEW,
  author: { login: 'crm107-ua' },
  commit: { message: 'Mejora el clima\n\nAhora llueve.', author: { name: 'Otro' } },
  files: [
    { filename: 'Runtime/Clima.cs', patch: '+lluvia' },
    { filename: 'Builds/Web.zip', patch: '+oid' },
    { filename: 'docs/CLIMA.md', patch: '+doc' },
  ],
};
const ok = (body) => ({ ok: true, json: async () => body });
const answer = (content) => ok({ choices: [{ message: { content } }] });
const REVIEW = {
  resumen: 'Ahora llueve en el pueblo.',
  cambios: ['Llueve por la tarde.', '', 'La lluvia moja el suelo.'],
  arquitectura: { nota: 8, motivo: 'Bien separado.' },
  funcionalidad: { nota: 7, motivo: 'Cumple.' },
  mejora: 'Reduce el acoplamiento.',
};
const version = { ok: true, text: async () => 'x:\n  visionOSBundleVersion: 1.0\n  bundleVersion: 0.11.3\n' };

const AHEAD = { status: 'ahead', commits: [githubCommit], files: githubCommit.files };

function setup({ failWrite = false, failAi = false, failVersion = false, compare = AHEAD } = {}) {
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
      if (url.includes('/compare/')) return ok(compare);
      if (url.includes('api.github.com')) return ok(githubCommit);
      if (url.includes('raw.githubusercontent.com')) return failVersion ? { ok: false, status: 404 } : version;
      return failAi ? { ok: false, status: 500 } : answer(JSON.stringify(REVIEW));
    },
    logger: { log() {}, error: (line) => errors.push(line) },
  });
  return { watcher, files, sent, urls, errors };
}

(async () => {
  // One commit: version, news, scores, improvement, display name and real deployment time.
  let t = setup();
  await t.watcher.tick();
  await t.watcher.tick();
  assert.deepEqual(t.errors, []);
  assert.equal(t.sent.length, 1);
  assert.deepEqual(t.sent[0].allowedMentions, { parse: [] });
  const [embed] = t.sent[0].embeds;
  assert.equal(embed.title, 'Trollers Town 0.11.3');
  assert.equal(embed.description, [
    'Ahora llueve en el pueblo.',
    '',
    '- Llueve por la tarde.',
    '- La lluvia moja el suelo.',
    '',
    '**Arquitectura: 8/10.** Bien separado.',
    '**Funcionalidad: 7/10.** Cumple.',
    '**A mejorar:** Reduce el acoplamiento.',
    '',
    `Cheroky · 27/12/26, 13:40 · [Ver cambios](https://github.com/crm107-ua/trollers-town/commit/${NEW})`,
  ].join('\n'));
  assert.equal(embed.fields, undefined);
  assert.equal(t.urls.filter((url) => url.includes('api.github.com')).length, 1);
  assert.equal(JSON.parse(t.files.get('/state')).lastAnnouncedSha, NEW);

  // Several commits since the last notice are announced together, without merges.
  const fix = {
    sha: NEW, author: { login: 'limonro' }, commit: { message: 'Corrige el binario' }, parents: [{}],
  };
  const merge = { sha: NEW, author: { login: 'otro' }, commit: { message: 'Merge' }, parents: [{}, {}] };
  t = setup({ failAi: true, compare: { ...AHEAD, commits: [githubCommit, merge, fix] } });
  await t.watcher.tick();
  assert.ok(t.urls[0].endsWith(`/compare/${OLD}...${NEW}`));
  assert.ok(t.sent[0].embeds[0].description.startsWith(
    'Cambios de esta versión:\n\n- Corrige el binario\n- Mejora el clima\n\nCheroky, limonro · ',
  ));
  assert.match(t.sent[0].embeds[0].description, new RegExp(`/compare/${OLD}\\.\\.\\.${NEW}`));

  // A rollback or rewritten history falls back to the deployed commit.
  t = setup({ failAi: true, compare: { status: 'diverged', commits: [fix, fix], files: [] } });
  await t.watcher.tick();
  assert.match(t.sent[0].embeds[0].description, /^Mejora el clima\n\nCheroky · /);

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
  t = setup({ failAi: true, failVersion: true });
  await t.watcher.tick();
  assert.match(t.sent[0].embeds[0].description, /^Mejora el clima\n\nCheroky · /);
  assert.equal(t.sent[0].embeds[0].title, 'Nueva versión de Trollers Town');

  // Evidence: no binaries, small files whole, large ones cut. The author is not sent to the model.
  const files = [...githubCommit.files, { filename: 'Grande.cs', patch: 'x'.repeat(200_000) }];
  const commit = await fetchRelease({
    deployedSha: NEW,
    fetchImpl: async (url) => (url.includes('raw.') ? version : ok({ ...githubCommit, files })),
  });
  assert.match(commit.changes, /\+lluvia/);
  assert.match(commit.changes, /recortado por longitud/);
  assert.ok(commit.changes.length < 61_000);
  assert.doesNotMatch(commit.changes, /Web\.zip/);
  let request = '';
  const ask = (content) => describeCommit({
    apiKey: 'k', commit, fetchImpl: async (_url, options) => { request = options.body; return answer(content); },
  });
  const long = await ask(JSON.stringify({ ...REVIEW, resumen: 'Frase corta. '.repeat(100) }));
  assert.doesNotMatch(request, /crm107-ua|Cheroky/);
  assert.ok(long.text.length <= 350 && long.text.endsWith('.'));

  // Missing or invalid scores are left out, never made up; bad JSON uses the title.
  const partial = await ask(JSON.stringify({ resumen: 'Hola.', arquitectura: { nota: null }, funcionalidad: { nota: 42 } }));
  assert.match(buildDeploymentEmbed({ commit, review: partial, deployedAt: DEPLOYED_AT }).description, /^Hola\.\n\nCheroky · /);
  assert.equal((await ask('sin json')).text, 'Mejora el clima');

  // Binaries only: the title, without asking the model. Documentation only: no scores.
  const only = (list) => fetchRelease({
    deployedSha: NEW,
    fetchImpl: async (url) => (url.includes('raw.') ? version : ok({ ...githubCommit, files: list })),
  });
  const binary = await describeCommit({ apiKey: 'k', commit: await only([githubCommit.files[1]]), fetchImpl: assert.fail });
  assert.deepEqual(binary, { text: 'Mejora el clima', fallback: true });
  const docs = await describeCommit({
    apiKey: 'k', commit: await only([githubCommit.files[2]]), fetchImpl: async () => answer(JSON.stringify(REVIEW)),
  });
  assert.equal(docs.text, REVIEW.resumen);
  assert.equal(docs.architecture, null);
  assert.equal(docs.improvement, '');

  // The checked answer wins; if the check fails, the draft is published.
  const twoPasses = (second) => {
    let calls = 0;
    return describeCommit({
      apiKey: 'k', commit, fetchImpl: async () => { calls += 1; return calls === 1 ? answer(JSON.stringify(REVIEW)) : second; },
    });
  };
  assert.equal((await twoPasses(answer(JSON.stringify({ ...REVIEW, resumen: 'Corregido.' })))).text, 'Corregido.');
  assert.equal((await twoPasses({ ok: false, status: 500 })).text, REVIEW.resumen);

  console.log('trollers-town deployment notifier tests: ok');
})().catch((error) => { console.error(error); process.exit(1); });
