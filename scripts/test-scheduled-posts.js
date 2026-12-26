const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MessageFlags } = require('discord.js');
const { createScheduledPosts } = require('../src/services/scheduledPosts');
const { nextMadridTime } = require('../src/utils/scheduleTime');
const { run } = require('../src/services/compressor');

const author = { name: 'Usuario de prueba', iconURL: 'https://cdn.discordapp.com/embed/avatars/0.png' };
const guildId = '123456789012345678';
const channelId = '123456789012345679';
const videoId = '123456789012345680';
const textId = '123456789012345681';
const imageId = '123456789012345682';

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-schedule-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return {
    dir,
    tempDir: path.join(dir, 'temp'),
    scheduleDir: path.join(dir, 'scheduled'),
    maxFileSizeBytes: 10 * 1024 * 1024,
    maxDurationSeconds: 1800,
    allowedGuildIds: [guildId],
  };
}

function fakeClient(send) {
  return { isReady: () => true, channels: {
    async fetch(id) {
      assert.equal(id, channelId);
      return { guildId, send };
    },
  } };
}

test('HH:mm resolves to the next Madrid time with winter, summer and DST changes', () => {
  const at = (time, date) => new Date(nextMadridTime(time, Date.parse(date))).toISOString();
  assert.equal(at('20:30', '2026-12-14T19:00Z'), '2026-12-14T19:30:00.000Z');
  assert.equal(at('20:30', '2026-07-12T19:00Z'), '2026-07-13T18:30:00.000Z');
  assert.equal(at('02:30', '2026-10-25T00:45Z'), '2026-10-25T01:30:00.000Z');
  assert.throws(() => at('02:30', '2026-03-29T00:15Z'), /cambio de hora/);
  assert.throws(() => at('24:00', '2026-12-14T19:00Z'), /HH:mm/);
});

test('overdue posts send the author card first and retry failed media after restart', async (t) => {
  const config = await workspace(t);
  const media = path.join(config.dir, 'source.mp4');
  await fs.writeFile(media, 'survives deletion of the original');
  let time = Date.parse('2026-12-14T19:00Z');
  const post = { guildId, channelId, author, dueAt: time + 60000 };
  const sent = [];
  let failOnce = true;
  const client = fakeClient(async (payload) => {
    if (payload.nonce === videoId && failOnce) {
      failOnce = false;
      throw new Error('Temporary outage');
    }
    if (payload.files) {
      assert.equal(await fs.readFile(payload.files[0].attachment, 'utf8'), 'survives deletion of the original');
    }
    sent.push(payload);
  });
  const upload = async (_, file, key) => {
    assert.equal(await fs.readFile(file, 'utf8'), 'survives deletion of the original');
    assert.match(key, /scheduled-\d+\.mp4$/);
    return { publicUrl: 'https://example.com/hosted.mp4' };
  };
  const first = createScheduledPosts(client, config, { now: () => time, upload });
  const second = createScheduledPosts(client, config, { now: () => time, upload });
  const third = createScheduledPosts(client, config, { now: () => time, upload });
  t.after(() => Promise.all([first.stop(), second.stop(), third.stop()]));

  await first.schedule({ ...post, id: videoId, spoiler: true }, { filePath: media, delivery: 'attachment' });
  await first.schedule({ ...post, id: textId, text: 'Texto de prueba' });
  await first.schedule({ ...post, id: imageId, spoiler: true }, { filePath: media, delivery: 'r2' });
  await fs.unlink(media);
  await first.start();
  assert.equal(sent.length, 0);
  await first.stop();

  time += 120000;
  await second.start();
  assert.deepEqual(sent.map((payload) => payload.nonce), [`${videoId}-card`, textId, `${imageId}-card`, imageId]);
  assert.equal(sent[0].embeds[0].toJSON().author.name, author.name);
  assert.equal(sent[0].files, undefined);
  assert.equal(sent[1].embeds[0].toJSON().description, 'Texto de prueba');
  assert.equal(sent[2].embeds[0].toJSON().author.name, author.name);
  assert.equal(sent[3].content, '||https://example.com/hosted.mp4||');
  assert.equal(sent[3].embeds, undefined);
  assert.deepEqual(await fs.readdir(config.scheduleDir), [videoId]);
  await second.stop();

  time += 15000;
  await third.start();
  assert.equal(sent.length, 5);
  const attachment = sent[4];
  assert.equal(attachment.nonce, videoId);
  assert.equal(attachment.enforceNonce, true);
  assert.equal(attachment.embeds, undefined);
  assert.match(attachment.files[0].name, /^SPOILER_/);
  assert.deepEqual(await fs.readdir(config.scheduleDir), []);
});

function interaction(id, strings, attachments = {}) {
  const replies = [];
  const messages = [];
  return {
    id, guildId, channelId, replies, messages,
    user: { id: '123456789012345683', username: author.name, displayAvatarURL: () => author.iconURL },
    options: {
      getString: (name) => strings[name] ?? null,
      getBoolean: (name) => name === 'descripcion' || name === 'spoiler',
      getAttachment: (name) => attachments[name] ?? null,
    },
    async deferReply(payload) { replies.push(payload); },
    async editReply(payload) { replies.push(payload); },
    async reply(payload) { replies.push(payload); },
    async deleteReply() {},
    channel: { async send(payload) { messages.push(payload); } },
  };
}

test('slash commands publish immediately or keep the prepared card and media for later', async (t) => {
  const dl = require('../src/services/downloader');
  const calls = [];
  let cleanupCount = 0;
  t.mock.method(dl, 'downloadAndPrepare', async (_, opts) => {
    calls.push(opts);
    return {
      platform: 'youtube', delivery: 'attachment', filePath: 'video.mp4',
      caption: 'Texto del vídeo', cleanup: () => { cleanupCount += 1; },
    };
  });
  const { video, programar } = require('../src/commands');
  assert.deepEqual(video.data.toJSON().options.map((option) => option.name), ['url', 'descripcion', 'spoiler', 'ver_juntos', 'programar']);
  assert.deepEqual(programar.data.toJSON().options.map((option) => [option.name, option.required]), [
    ['hora', true], ['texto', false], ['video', false], ['imagen', false], ['gif', false],
  ]);
  const url = 'https://www.youtube.com/watch?v=4OxS96K5F8E';
  const instant = interaction(videoId, { url, calidad: 'alta' });
  await video.execute(instant);
  assert.equal(instant.messages.length, 2);
  assert.equal(calls[0].qualityMode, 'auto');
  assert.equal(calls[0].deferHostedUpload, false);
  assert.equal(instant.messages[0].embeds[0].toJSON().description, 'Texto del vídeo');

  const scheduled = interaction(videoId, { url, programar: '20:30' });
  const text = interaction(textId, { texto: 'Aviso', hora: '20:30' });
  const saved = [];
  const context = { scheduledPosts: { async schedule(...args) { saved.push(args); } } };
  await video.execute(scheduled, context);
  await programar.execute(text, context);
  assert.equal(calls[1].deferHostedUpload, true);
  assert.equal(scheduled.messages.length, 0);
  assert.equal(text.messages.length, 0);
  assert.equal(saved[0][0].text, 'Texto del vídeo');
  assert.equal(saved[0][0].spoiler, true);
  assert.equal(saved[1][0].text, 'Aviso');
  for (const command of [scheduled, text]) {
    assert.match(command.replies.at(-1).content, /^Guardado para el \*\*.+\*\* en este canal\.$/);
  }
  assert.equal(cleanupCount, 2);
});

test('/programar sends the author card before the original GIF URL, including saved share links', async (t) => {
  const { programar } = require('../src/commands');
  const config = await workspace(t);
  const slug = 'heart-shape-heart-sign';
  const share = 'https://klipy.com/gifs/heart-shape-heart-sign';
  const original = 'https://static.klipy.com/ii/d7aec6f6f171607374b2065c836f92f4/35/b1/IrV7P7To.gif';
  const giphy = 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/giphy.gif?source=discord';
  const sent = [];
  const client = fakeClient(async (payload) => { sent.push(payload); });
  const scheduler = createScheduledPosts(client, config);
  const restarted = createScheduledPosts(client, config, { now: () => Date.now() + 2 * 86400000 });
  t.after(() => Promise.all([scheduler.stop(), restarted.stop()]));
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.hostname === 'api.klipy.com') {
      assert.equal(url.searchParams.get('slugs'), slug);
      return Response.json({ data: { data: [{ slug, file: { hd: { gif: { url: original } } } }] } });
    }
    assert.equal(url.href, share);
    return new Response(`<head><meta property="og:image" content="${original}"></head>`);
  });

  const first = interaction(videoId, { hora: '20:30', gif: share });
  const second = interaction(textId, { hora: '20:30', texto: 'Con texto', gif: ` <${giphy}> ` });
  await programar.execute(first, { scheduledPosts: scheduler });
  await programar.execute(second, { scheduledPosts: scheduler });
  assert.match(first.replies.at(-1).content, /Guardado para/);
  assert.match(second.replies.at(-1).content, /Guardado para/);
  await scheduler.schedule({ id: imageId, guildId, channelId, author, dueAt: Date.now() + 86400000, gifUrl: share });

  assert.deepEqual(await fs.readdir(path.join(config.scheduleDir, videoId)), ['post.json']);
  const stored = JSON.parse(await fs.readFile(path.join(config.scheduleDir, videoId, 'post.json'), 'utf8'));
  assert.equal(stored.gifUrl, original);
  await restarted.start();
  const cards = sent.filter((payload) => payload.embeds);
  assert.equal(cards.length, 3);
  for (const [id, url] of [[videoId, original], [textId, giphy], [imageId, original]]) {
    const index = sent.findIndex((payload) => payload.nonce === `${id}-card`);
    assert.ok(index >= 0);
    assert.equal(sent[index].embeds[0].toJSON().author.name, author.name);
    assert.equal(sent[index + 1].nonce, id);
    assert.equal(sent[index + 1].content, url);
  }
  assert.equal(cards.find((payload) => payload.nonce === `${textId}-card`).embeds[0].toJSON().description, 'Con texto');
  assert.ok(sent.every((payload) => payload.files === undefined));
  assert.equal(fetch.mock.calls.length, 2);
  assert.deepEqual(await fs.readdir(config.scheduleDir), []);
});

test('GIF share pages prefer the original GIF from the provider over previews', async (t) => {
  const { resolveGifLink } = require('../src/providers/gifLinks');
  const giphyShare = 'https://giphy.com/gifs/cat-JIX9t2j0ZTN9S';
  const giphyPage = 'https://giphy.com/gifs/JIX9t2j0ZTN9S';
  const giphyGif = 'https://media4.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif?x=1&y=2';
  const tenorPage = 'https://tenor.com/view/cat-heart-gif-2288393601976623407';
  const tenorGif = 'https://media1.tenor.com/m/H8IB20gX4S8AAAAC/cat-heart-cat.gif';
  const klipyGif = 'https://static.klipy.com/ii/fixture/original.gif';
  const klipyPage = 'https://klipy.com/gifs/another-gif';
  const klipyApi = 'https://api.klipy.com/api/v1/test-key/gifs/items?slugs=another-gif';
  const pages = new Map([
    [giphyShare, Response.redirect(giphyPage)],
    [giphyPage, new Response(`<head>
      <meta name="twitter:image" content="https://media4.giphy.com/media/example/giphy_s.gif">
      <meta property="og:image" content="https://media4.giphy.com/media/example/giphy.webp">
      <meta property="og:image" content="https://example.com/untrusted.gif">
      <meta content='${giphyGif.replace('&', '&amp;')}' property='og:image'>
    </head>`)],
    [tenorPage, new Response(`<head><meta property="og:image" content="${tenorGif}"></head>`)],
    [klipyPage, new Response(`<head><meta property="og:image" content="${klipyGif}"></head>`)],
    [klipyApi, Response.json({ data: { data: [{ slug: 'another-gif', file: { hd: { gif: { url: klipyGif } } } }] } })],
  ]);
  t.mock.method(globalThis, 'fetch', async (url) => pages.get(url.href));
  assert.equal(await resolveGifLink(giphyShare), giphyGif);
  assert.equal(await resolveGifLink(tenorPage), tenorGif);
  assert.equal(await resolveGifLink(klipyPage), klipyGif);
  assert.equal(await resolveGifLink(klipyPage, 'test-key'), klipyGif);
});

test('/programar requests a direct GIF instead of following a share page redirect off the provider', async (t) => {
  const { programar } = require('../src/commands');
  const page = 'https://tenor.com/view/redirected-gif';
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.redirect('https://example.com/'));
  const command = interaction(imageId, { hora: '20:30', gif: page });
  await programar.execute(command, { scheduledPosts: { schedule: () => assert.fail('GIF was not resolved') } });
  assert.match(command.replies.at(-1).content, /Pega el enlace directo al archivo/);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url.href), [page]);
});

test('a saved GIF selection still publishes with the author card after restart', async (t) => {
  const config = await workspace(t);
  const sent = [];
  const client = fakeClient(async (payload) => { sent.push(payload); });
  const scheduler = createScheduledPosts(client, config);
  const restarted = createScheduledPosts(client, config, { now: () => Date.now() + 2 * 86400000 });
  t.after(() => Promise.all([scheduler.stop(), restarted.stop()]));

  await scheduler.schedule({
    id: textId, guildId, channelId, dueAt: Date.now(), author, text: '¡Felicidades!', gifEmoji: '1f382',
  });
  await restarted.start();
  assert.equal(sent.length, 1);
  const card = sent[0].embeds[0].toJSON();
  assert.equal(card.author.name, author.name);
  assert.equal(card.description, '¡Felicidades!');
  assert.match(card.image.url, /1f382\/512\.gif$/);
  assert.deepEqual(await fs.readdir(config.scheduleDir), []);
});

test('/programar requires content and rejects text or unsupported links in gif', async () => {
  const { programar } = require('../src/commands');
  const scheduledPosts = { schedule: () => assert.fail('Invalid input must not be scheduled') };
  const blank = interaction(textId, { hora: '20:30' });
  await programar.execute(blank, { scheduledPosts });
  assert.match(blank.replies[0].content, /Añade texto/);
  assert.equal(blank.replies[0].flags, MessageFlags.Ephemeral);

  for (const gif of ['aplausos', 'http://example.com/reaction.gif', 'https://tenor.com.example/reaction']) {
    const invalid = interaction(imageId, { hora: '20:30', gif });
    await programar.execute(invalid, { scheduledPosts });
    assert.match(invalid.replies[0].content, /pega un enlace HTTPS/);
    assert.equal(invalid.replies[0].flags, MessageFlags.Ephemeral);
  }
});

test('/programar rejects an oversized video before fetching it', async (t) => {
  const { getConfig } = require('../src/config');
  const { validateUploadSize } = require('../src/services/uploadedMedia');
  const { programar } = require('../src/commands');
  const previous = process.env.MAX_UPLOAD_VIDEO_MB;
  delete process.env.MAX_UPLOAD_VIDEO_MB;
  t.after(() => {
    if (previous === undefined) delete process.env.MAX_UPLOAD_VIDEO_MB;
    else process.env.MAX_UPLOAD_VIDEO_MB = previous;
  });
  const cap = 200 * 1024 * 1024;
  assert.equal(getConfig().maxUploadVideoBytes, cap);
  validateUploadSize({ size: cap }, getConfig(), 'video');

  process.env.MAX_UPLOAD_VIDEO_MB = '12.5';
  const limit = 12.5 * 1024 * 1024;
  assert.equal(getConfig().maxUploadVideoBytes, limit);
  const never = () => assert.fail('Invalid input must not be fetched or scheduled');
  t.mock.method(globalThis, 'fetch', never);
  const context = { scheduledPosts: { schedule: never } };
  const large = interaction(videoId, { hora: '20:30' }, {
    video: { url: 'https://cdn.discordapp.com/attachments/1/2/video', size: limit + 1 },
  });
  await programar.execute(large, context);
  assert.match(large.replies.at(-1).content, /vídeo original supera el límite de 12,5 MB/);
});

test('/programar saves signed Discord video and image uploads and accepts a regular GIF attachment', async (t) => {
  const { programar } = require('../src/commands');
  const config = await workspace(t);
  const previous = { TEMP_DIR: process.env.TEMP_DIR, R2_ENABLED: process.env.R2_ENABLED };
  process.env.TEMP_DIR = config.tempDir;
  process.env.R2_ENABLED = '0';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const sent = [];
  const scheduler = createScheduledPosts(fakeClient(async (payload) => {
    sent.push({ payload, files: await Promise.all((payload.files ?? []).map((file) => fs.readFile(file.attachment))) });
  }), config, { now: () => Date.now() + 2 * 86400000 });
  t.after(() => scheduler.stop());
  const ctx = { scheduledPosts: scheduler };
  const input = path.join(config.dir, 'fixture.mp4');
  await run('ffmpeg', [
    '-f', 'lavfi', '-i', 'testsrc2=size=480x854:rate=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '2', '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', input,
  ]);
  const picture = path.join(config.dir, 'fixture.png');
  await run('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=1', '-frames:v', '1', '-threads', '1', picture]);
  const animation = path.join(config.dir, 'fixture.gif');
  await run('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc2=size=32x32:rate=5', '-t', '1', animation]);
  const [videoBytes, pictureBytes, gifBytes] = await Promise.all([
    fs.readFile(input), fs.readFile(picture), fs.readFile(animation),
  ]);
  const video = {
    url: 'https://cdn.discordapp.com/ephemeral-attachments/1/2/clip.mp4?ex=test&is=test&hm=video', size: videoBytes.length,
  };
  const imagen = {
    url: 'https://media.discordapp.net/ephemeral-attachments/1/3/foto.png?ex=test&is=test&hm=image', size: pictureBytes.length,
  };
  const regularGif = { url: 'https://cdn.discordapp.com/attachments/1/4/animacion.gif?hm=gif', size: gifBytes.length };
  const fixtures = new Map([[video.url, videoBytes], [imagen.url, pictureBytes], [regularGif.url, gifBytes]]);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(fixtures.has(url.href), 'The complete signed URL must be used');
    return new Response(fixtures.get(url.href));
  });
  const gif = 'https://example.com/aplausos.GIF?size=512';
  const combined = interaction(videoId, { hora: '20:30', texto: 'Vídeo y GIF', gif }, { video, imagen });
  combined.attachmentSizeLimit = 160 * 1024;
  assert.ok(video.size > combined.attachmentSizeLimit);
  await programar.execute(combined, ctx);
  assert.match(combined.replies.at(-1).content, /Guardado para/);
  const saved = path.join(config.scheduleDir, videoId, 'media-1.mp4');
  assert.ok((await fs.stat(saved)).size <= combined.attachmentSizeLimit);
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', saved,
  ]);
  assert.deepEqual(JSON.parse(stdout).streams, [
    { codec_name: 'h264', width: 480, height: 854 }, { codec_name: 'aac' },
  ]);

  const gifOnly = interaction(imageId, { hora: '20:30' }, { imagen: regularGif });
  await programar.execute(gifOnly, ctx);
  assert.match(gifOnly.replies.at(-1).content, /Guardado para/);
  assert.deepEqual(await fs.readFile(path.join(config.scheduleDir, imageId, 'media.gif')), gifBytes);
  assert.deepEqual(await fs.readdir(config.tempDir), []);
  await scheduler.start();
  assert.equal(sent.length, 4);
  assert.deepEqual(sent.map(({ payload }) => payload.nonce), [`${videoId}-card`, videoId, `${imageId}-card`, imageId]);
  assert.equal(sent[0].payload.embeds[0].toJSON().description, 'Vídeo y GIF');
  assert.deepEqual(sent[0].files, []);
  assert.equal(sent[1].payload.content, gif);
  assert.equal(sent[1].payload.embeds, undefined);
  assert.deepEqual(sent[1].payload.files.map((file) => file.name), ['programado-1.mp4', 'programado-2.png']);
  assert.deepEqual(sent[1].files[1], pictureBytes);
  assert.equal(sent[2].payload.embeds[0].toJSON().author.name, author.name);
  assert.deepEqual(sent[3].files, [gifBytes]);
  assert.deepEqual(await fs.readdir(config.scheduleDir), []);
});
