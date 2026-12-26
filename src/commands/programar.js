const { MessageFlags, SlashCommandBuilder } = require('discord.js');
const { getConfig } = require('../config');
const { parseGifUrl, resolveGifLink } = require('../providers/gifLinks');
const { enqueue } = require('../services/jobQueue');
const { prepareUploadedMedia, validateUploadSize } = require('../services/uploadedMedia');
const { createJobAudit } = require('../utils/audit');
const { explainFailure } = require('../services/errorExplainer');
const { formatTimestamp } = require('../utils/logger');
const { createProgressReporter } = require('../utils/progress');
const { requester } = require('../utils/publication');
const { nextMadridTime, scheduleConfirmation } = require('../utils/scheduleTime');

const attachmentFlag = (file) => file && `${file.name} (${(file.size / 1024 / 1024).toFixed(2)}MB)`;

const data = new SlashCommandBuilder()
  .setName('programar')
  .setDescription('Programa texto, vídeo, imagen o un GIF por enlace')
  .addStringOption((option) => option.setName('hora')
    .setDescription('Hora de envío (HH:mm), por ejemplo 20:30').setMaxLength(5).setRequired(true))
  .addStringOption((option) => option.setName('texto')
    .setDescription('Texto que aparecerá en el mensaje').setMaxLength(4096))
  .addAttachmentOption((option) => option.setName('video')
    .setDescription('Vídeo de tu galería para comprimir'))
  .addAttachmentOption((option) => option.setName('imagen')
    .setDescription('Imagen o GIF animado de tu galería'))
  .addStringOption((option) => option.setName('gif')
    .setDescription('Pega el enlace HTTPS de un GIF (archivo .gif, KLIPY, GIPHY o Tenor)')
    .setMaxLength(2000));

async function execute(interaction, { scheduledPosts }) {
  const text = interaction.options.getString('texto')?.trim() || '';
  const attachments = [
    { kind: 'video', file: interaction.options.getAttachment('video') },
    { kind: 'image', file: interaction.options.getAttachment('imagen') },
  ].filter(({ file }) => file);
  const config = getConfig();
  const sizeLimit = interaction.attachmentSizeLimit;
  const audit = createJobAudit({
    command: 'programar',
    interaction,
    flags: {
      hora: interaction.options.getString('hora'),
      texto: text ? `${text.length}car` : false,
      video: attachmentFlag(interaction.options.getAttachment('video')),
      imagen: attachmentFlag(interaction.options.getAttachment('imagen')),
      gif: Boolean(interaction.options.getString('gif')),
    },
  });
  let dueAt;
  let gifUrl;
  try {
    dueAt = nextMadridTime(interaction.options.getString('hora', true), interaction.createdTimestamp);
    gifUrl = parseGifUrl(interaction.options.getString('gif'));
    if (!text && !attachments.length && !gifUrl) {
      throw new Error('Añade texto, un adjunto o un enlace de GIF en `gif` para programar la publicación.');
    }
    for (const { kind, file } of attachments) validateUploadSize(file, config, kind, sizeLimit);
  } catch (err) {
    audit.reject('entrada_invalida', err.message);
    await interaction.reply({ content: err.message, flags: MessageFlags.Ephemeral });
    return;
  }

  audit.received();
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const post = {
    id: interaction.id, guildId: interaction.guildId, channelId: interaction.channelId,
    dueAt, author: requester(interaction), text,
    requestedBy: { id: interaction.user.id, username: interaction.user.username },
  };
  let progress;
  try {
    if (gifUrl) post.gifUrl = await resolveGifLink(gifUrl, config.klipyApiKey);
    if (attachments.length) {
      progress = createProgressReporter(interaction, { qualityMode: 'auto' });
      let queueLogged = false;
      await enqueue(async () => {
        const prepared = [];
        try {
          for (const [index, { kind, file }] of attachments.entries()) {
            prepared.push(await prepareUploadedMedia(file, config, {
              kind, sizeLimit, traceId: interaction.id,
              report: kind === 'video' ? audit.media : undefined,
              onProgress: (percent, stage) => {
                audit.markStage(stage);
                return progress.update((index * 100 + percent) / attachments.length, stage);
              },
            }));
          }
          await scheduledPosts.schedule(post, prepared);
        } finally {
          for (const result of prepared) await result.cleanup();
        }
      }, {
        onQueued: (info) => {
          if (info.position <= 0) return;
          progress.setQueued(info).catch(() => {});
          if (!queueLogged) audit.queued(info.position);
          queueLogged = true;
        },
        onStart: () => audit.markStage('download'),
      });
    } else {
      await scheduledPosts.schedule(post);
    }
  } catch (err) {
    await progress?.close();
    const message = await explainFailure(err, {
      provider: gifUrl && !attachments.length ? 'GIF' : 'archivo subido a Discord', stage: audit.stage, audit,
    });
    audit.fail('fallido', err, message);
    await interaction.editReply({
      content: `No se pudo programar: ${message}`, embeds: [], components: [],
    }).catch(() => {});
    return;
  }

  audit.succeed('programado', { publicacion: formatTimestamp(new Date(dueAt)) });
  await progress?.close();
  await interaction.editReply({ content: scheduleConfirmation(dueAt), embeds: [] }).catch(() => {});
}

module.exports = { data, execute };
