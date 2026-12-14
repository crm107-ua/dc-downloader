const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Client, Events, InteractionType, MessageFlags } = require('discord.js');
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

test('restart delivers overdue text, attachment and hosted video with a persisted retry', async (t) => {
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
  assert.deepEqual(sent.map((payload) => payload.nonce), [textId, imageId]);
  assert.equal(sent[0].embeds[0].toJSON().description, 'Texto de prueba');
  assert.equal(sent[1].content, '||https://example.com/hosted.mp4||');
  assert.deepEqual(await fs.readdir(config.scheduleDir), [videoId]);
  await second.stop();

  time += 15000;
  await third.start();
  assert.equal(sent.length, 3);
  const attachment = sent[2];
  assert.equal(attachment.nonce, videoId);
  assert.equal(attachment.enforceNonce, true);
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

function simulatePicker(command, onRender) {
  command.client = new Client({ intents: [] });
  const recordReply = command.editReply;
  let nextId = 0;
  const emit = (input) => command.client.emit(Events.InteractionCreate, {
    id: String(++nextId), type: InteractionType.MessageComponent,
    user: command.user, channelId: command.channelId, async deferUpdate() {}, ...input,
  });
  command.editReply = async (payload) => {
    await recordReply(payload);
    if (payload.components?.length) onRender(payload, emit);
  };
}

function pickerComponent(payload, action) {
  return payload.components.flatMap((row) => row.toJSON().components)
    .find((item) => item.custom_id.endsWith(`:${action}`));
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
  assert.deepEqual(video.data.toJSON().options.map((option) => option.name), ['url', 'descripcion', 'spoiler', 'programar']);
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
  assert.match(scheduled.replies.at(-1).content, /hora de Madrid/);
  assert.equal(cleanupCount, 2);
});

test('/programar publishes a GIF picker link as native Discord message content after recovery', async (t) => {
  const { programar } = require('../src/commands');
  const config = await workspace(t);
  const gif = 'https://klipy.com/gifs/gif.gif';
  const giphy = 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/giphy.gif?source=discord';
  const sent = [];
  const client = fakeClient(async (payload) => { sent.push(payload); });
  const scheduler = createScheduledPosts(client, config);
  const restarted = createScheduledPosts(client, config, { now: () => Date.now() + 2 * 86400000 });
  t.after(() => Promise.all([scheduler.stop(), restarted.stop()]));

  const first = interaction(videoId, { hora: '20:30', gif });
  const second = interaction(textId, { hora: '20:30', texto: 'Con texto', gif: ` <${giphy}> ` });
  await programar.execute(first, { scheduledPosts: scheduler });
  await programar.execute(second, { scheduledPosts: scheduler });
  assert.match(first.replies.at(-1).content, /Guardado para/);
  assert.match(second.replies.at(-1).content, /Guardado para/);

  const invalid = interaction(imageId, { hora: '20:30', gif: 'https://example.com/gif.gif' });
  await programar.execute(invalid, { scheduledPosts: scheduler });
  assert.match(invalid.replies.at(-1).content, /selector de Discord/);

  assert.deepEqual(await fs.readdir(path.join(config.scheduleDir, videoId)), ['post.json']);
  await restarted.start();
  assert.deepEqual(sent.map((payload) => payload.content), [gif, giphy]);
  assert.equal(sent[1].embeds[0].toJSON().description, 'Con texto');
  assert.equal(sent[0].files, undefined);
  assert.deepEqual(await fs.readdir(config.scheduleDir), []);
});

test('/programar searches and selects a GIF privately, then publishes it with the author card after restart', async (t) => {
  const { programar } = require('../src/commands');
  const { gifImageUrl } = require('../src/services/gifCatalog');
  const config = await workspace(t);
  const sent = [];
  const client = fakeClient(async (payload) => { sent.push(payload); });
  const scheduler = createScheduledPosts(client, config);
  const restarted = createScheduledPosts(client, config, { now: () => Date.now() + 2 * 86400000 });
  t.after(() => Promise.all([scheduler.stop(), restarted.stop()]));

  const picker = interaction(textId, { hora: '20:30' });
  const steps = ['next', 'search', 'select'];
  simulatePicker(picker, (payload, emit) => {
    const step = steps.shift();
    const menu = pickerComponent(payload, 'select');
    const customId = pickerComponent(payload, step).custom_id;
    if (step === 'next') assert.match(payload.content, /Página 1 de/);
    if (step === 'search') assert.match(payload.content, /Página 2 de/);
    if (step === 'select') {
      assert.match(menu.options[0].label, /Tarta de cumpleaños/);
      assert.equal(payload.embeds[0].toJSON().thumbnail.url, gifImageUrl('1f382'));
    }
    emit({ customId, user: { id: 'other' } });
    emit({ customId: 'stale:select' });
    emit({
      customId, values: [menu.options[0].value],
      async showModal(modal) {
        const body = modal.toJSON();
        assert.equal(body.title, 'Buscar GIF');
        emit({
          type: InteractionType.ModalSubmit, customId: body.custom_id,
          fields: { getTextInputValue: () => 'CUMPLEAÑOS' },
        });
      },
    });
  });
  await programar.execute(picker, { scheduledPosts: scheduler });
  assert.deepEqual(steps, []);
  assert.equal(picker.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(picker.replies.at(-1).content, /Guardado para/);
  assert.deepEqual(await fs.readdir(path.join(config.scheduleDir, textId)), ['post.json']);

  const combined = interaction(imageId, { hora: '20:30', texto: 'Buen trabajo', gif: 'aplausos' });
  simulatePicker(combined, (payload, emit) => {
    const menu = pickerComponent(payload, 'select');
    assert.equal(menu.options[0].value, '1f44f');
    emit({ customId: menu.custom_id, values: ['1f44f'] });
  });
  await programar.execute(combined, { scheduledPosts: scheduler });

  await restarted.start();
  const birthday = sent.find(({ nonce }) => nonce === textId);
  const applause = sent.find(({ nonce }) => nonce === imageId);
  assert.equal(birthday.embeds[0].toJSON().author.name, author.name);
  assert.equal(birthday.embeds[0].toJSON().image.url, gifImageUrl('1f382'));
  assert.equal(applause.embeds[0].toJSON().description, 'Buen trabajo');
  assert.equal(applause.embeds[0].toJSON().image.url, gifImageUrl('1f44f'));
  assert.deepEqual(await fs.readdir(config.scheduleDir), []);
});

test('/programar does not book a post if the GIF picker expires or is cancelled', async () => {
  const { programar } = require('../src/commands');
  const scheduledPosts = { schedule: () => assert.fail('No GIF was chosen') };
  for (const cancelled of [false, true]) {
    const dropdown = interaction(textId, { hora: '20:30', gif: 'sin-resultados' });
    simulatePicker(dropdown, (payload, emit) => {
      assert.match(payload.content, /No hay GIF/);
      if (!cancelled) {
        dropdown.client.emit(Events.ChannelDelete, { id: dropdown.channelId });
        return;
      }
      emit({
        customId: pickerComponent(payload, 'search').custom_id,
        async showModal() {
          emit({ customId: pickerComponent(payload, 'cancel').custom_id });
        },
      });
    });
    await programar.execute(dropdown, { scheduledPosts });
    assert.match(dropdown.replies.at(-1).content, cancelled ? /cancelada/ : /caducado/);
    assert.deepEqual(dropdown.replies.at(-1).components, []);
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

test('/programar combines text, gallery video and animated GIF, and cleans both copies after sending', async (t) => {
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
    sent.push({ payload, files: await Promise.all(payload.files.map((file) => fs.readFile(file.attachment))) });
  }), config, { now: () => Date.now() + 2 * 86400000 });
  t.after(() => scheduler.stop());
  const ctx = { scheduledPosts: scheduler };
  const input = path.join(config.dir, 'fixture.mp4');
  await run('ffmpeg', [
    '-f', 'lavfi', '-i', 'testsrc2=size=480x854:rate=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '2', '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', input,
  ]);
  const animation = path.join(config.dir, 'fixture.gif');
  await run('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc2=size=32x32:rate=5', '-t', '1', animation]);
  const [videoBytes, gifBytes] = await Promise.all([fs.readFile(input), fs.readFile(animation)]);
  const video = { url: 'https://cdn.discordapp.com/attachments/1/2/video', size: videoBytes.length };
  const imagen = { url: 'https://cdn.discordapp.com/attachments/1/3/gif', size: gifBytes.length };
  t.mock.method(globalThis, 'fetch', async (url) => new Response(url.href === video.url ? videoBytes : gifBytes));
  const combined = interaction(videoId, { hora: '20:30', texto: 'Vídeo y GIF', gif: 'aplausos' }, { video, imagen });
  simulatePicker(combined, (payload, emit) => {
    const menu = pickerComponent(payload, 'select');
    emit({ customId: menu.custom_id, values: [menu.options[0].value] });
  });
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

  const gifOnly = interaction(imageId, { hora: '20:30' }, { imagen });
  await programar.execute(gifOnly, ctx);
  assert.match(gifOnly.replies.at(-1).content, /Guardado para/);
  assert.deepEqual(await fs.readFile(path.join(config.scheduleDir, imageId, 'media.gif')), gifBytes);
  assert.deepEqual(await fs.readdir(config.tempDir), []);
  await scheduler.start();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].payload.embeds[0].toJSON().description, 'Vídeo y GIF');
  assert.match(sent[0].payload.embeds[0].toJSON().image.url, /1f44f\/512\.gif$/);
  assert.deepEqual(sent[0].payload.files.map((file) => file.name), ['programado-1.mp4', 'programado-2.gif']);
  assert.deepEqual(sent[0].files[1], gifBytes);
  assert.deepEqual(sent[1].files, [gifBytes]);
  assert.deepEqual(await fs.readdir(config.scheduleDir), []);
});
