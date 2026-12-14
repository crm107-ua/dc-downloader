const { MessageFlags, SlashCommandBuilder } = require('discord.js');
const { getConfig } = require('../config');
const { enqueue } = require('../services/jobQueue');
const { prepareUploadedMedia, validateUploadSize } = require('../services/uploadedMedia');
const { formatDownloadError } = require('../utils/downloadError');
const { createProgressReporter } = require('../utils/progress');
const { requester } = require('../utils/publication');
const { nextMadridTime, scheduleConfirmation } = require('../utils/scheduleTime');

const GIF_HOSTS = ['klipy.com', 'giphy.com', 'tenor.com', 'gph.is'];

function parseGifUrl(value) {
  const link = value?.trim().replace(/^<(https:\/\/.+)>$/, '$1');
  if (!link) return null;

  const url = URL.canParse(link) ? new URL(link) : null;
  if (
    url?.protocol !== 'https:' || url.username || url.password || url.port ||
    url.pathname === '/' || url.href.length > 2000 || /[\s<>|`]/.test(link) ||
    !GIF_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  ) {
    throw new Error('Pega el enlace de un GIF copiado desde el selector de Discord (KLIPY, GIPHY o Tenor).');
  }
  return url.href;
}

const data = new SlashCommandBuilder()
  .setName('programar')
  .setDescription('Programa una publicación con texto, vídeo, imagen o GIF en este canal')
  .addStringOption((option) => option.setName('hora')
    .setDescription('Hora de envío en España peninsular (HH:mm)').setMaxLength(5).setRequired(true))
  .addStringOption((option) => option.setName('texto')
    .setDescription('Texto que aparecerá en el mensaje').setMaxLength(4096))
  .addAttachmentOption((option) => option.setName('video')
    .setDescription('Vídeo de tu galería para comprimir'))
  .addAttachmentOption((option) => option.setName('imagen')
    .setDescription('Imagen o GIF animado de tu galería'))
  .addStringOption((option) => option.setName('gif')
    .setDescription('Enlace del selector de GIF de Discord (Mayús + clic o mantén pulsado)')
    .setMaxLength(2000));

async function execute(interaction, { scheduledPosts }) {
  const text = interaction.options.getString('texto')?.trim() || '';
  const attachments = [
    { kind: 'video', file: interaction.options.getAttachment('video') },
    { kind: 'image', file: interaction.options.getAttachment('imagen') },
  ].filter(({ file }) => file);
  const config = getConfig();
  const sizeLimit = interaction.attachmentSizeLimit;
  let dueAt;
  let gifUrl;
  try {
    dueAt = nextMadridTime(interaction.options.getString('hora', true));
    gifUrl = parseGifUrl(interaction.options.getString('gif'));
    if (!text && !attachments.length && !gifUrl) {
      throw new Error('Añade texto, vídeo, imagen o un GIF para programar.');
    }
    for (const { kind, file } of attachments) validateUploadSize(file, config, kind, sizeLimit);
  } catch (err) {
    await interaction.reply({ content: err.message, flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const post = {
    id: interaction.id, guildId: interaction.guildId, channelId: interaction.channelId,
    dueAt, author: requester(interaction), text, ...(gifUrl ? { gifUrl } : {}),
  };
  const progress = attachments.length ? createProgressReporter(interaction, { qualityMode: 'auto' }) : null;
  try {
    if (progress) {
      await enqueue(async () => {
        const prepared = [];
        try {
          for (const [index, { kind, file }] of attachments.entries()) {
            prepared.push(await prepareUploadedMedia(file, config, {
              kind, sizeLimit, traceId: interaction.id,
              onProgress: (percent, stage) => progress.update(
                (index * 100 + percent) / attachments.length, stage
              ),
            }));
          }
          await scheduledPosts.schedule(post, prepared);
        } finally {
          for (const result of prepared) await result.cleanup();
        }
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
