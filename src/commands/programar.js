const { MessageFlags, SlashCommandBuilder } = require('discord.js');
const { getConfig } = require('../config');
const { enqueue } = require('../services/jobQueue');
const { prepareUploadedMedia } = require('../services/uploadedMedia');
const { formatDownloadError } = require('../utils/downloadError');
const { createProgressReporter } = require('../utils/progress');
const { requester } = require('../utils/publication');
const { nextMadridTime, scheduleConfirmation } = require('../utils/scheduleTime');

const data = new SlashCommandBuilder()
  .setName('programar')
  .setDescription('Programa un texto con una imagen o un vídeo opcional en este canal')
  .addStringOption((option) => option.setName('hora')
    .setDescription('Hora de envío en España peninsular (HH:mm)').setMaxLength(5).setRequired(true))
  .addStringOption((option) => option.setName('texto')
    .setDescription('Texto que aparecerá en el mensaje').setMaxLength(4096).setRequired(true))
  .addAttachmentOption((option) => option.setName('archivo')
    .setDescription('Vídeo o imagen de tu galería (opcional)'));

async function execute(interaction, { scheduledPosts }) {
  const text = interaction.options.getString('texto', true).trim();
  let dueAt;
  try {
    dueAt = nextMadridTime(interaction.options.getString('hora', true));
    if (!text) throw new Error('Escribe el texto de la publicación.');
  } catch (err) {
    await interaction.reply({ content: err.message, flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const post = {
    id: interaction.id, guildId: interaction.guildId, channelId: interaction.channelId,
    dueAt, author: requester(interaction), text,
  };
  const attachment = interaction.options.getAttachment('archivo');
  const progress = attachment ? createProgressReporter(interaction, { qualityMode: 'auto' }) : null;
  try {
    if (attachment) {
      await enqueue(async () => {
        const result = await prepareUploadedMedia(attachment, getConfig(), {
          sizeLimit: interaction.attachmentSizeLimit,
          traceId: interaction.id,
          onProgress: (percent, stage) => progress.update(percent, stage),
        });
        try { await scheduledPosts.schedule(post, result); } finally { await result.cleanup(); }
      }, {
        onQueued: (info) => { if (info.position > 0) progress.setQueued(info).catch(() => {}); },
      });
    } else {
      await scheduledPosts.schedule(post);
    }
  } catch (err) {
    await progress?.close();
    await interaction.editReply({
      content: `No se pudo programar: ${formatDownloadError(err.message)}`, embeds: [],
    }).catch(() => {});
    return;
  }

  await progress?.close();
  await interaction.editReply({ content: scheduleConfirmation(dueAt), embeds: [] }).catch(() => {});
}

module.exports = { data, execute };
