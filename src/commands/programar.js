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
  const link = value?.trim().replace(/^<(https:\/\/.+)>$/i, '$1');
  if (!link) return null;

  const url = /^https:\/\//i.test(link) && URL.canParse(link) ? new URL(link) : null;
  const isGifLink = url && (/\.gif$/i.test(url.pathname) ||
    GIF_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`)));
  if (
    !isGifLink || url.username || url.password || url.port || url.pathname === '/' ||
    url.href.length > 2000 || /[\\\s<>|`]/.test(link)
  ) {
    throw new Error('En `gif`, pega un enlace HTTPS directo a un `.gif` o un enlace de KLIPY, GIPHY o Tenor.');
  }
  return url.href;
}

const data = new SlashCommandBuilder()
  .setName('programar')
  .setDescription('Programa texto, vídeo, imagen o un GIF por enlace')
  .addStringOption((option) => option.setName('hora')
    .setDescription('Hora de envío en España peninsular (HH:mm)').setMaxLength(5).setRequired(true))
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
  let dueAt;
  let gifUrl;
  try {
    dueAt = nextMadridTime(interaction.options.getString('hora', true));
    gifUrl = parseGifUrl(interaction.options.getString('gif'));
    if (!text && !attachments.length && !gifUrl) {
      throw new Error('Añade texto, un adjunto o un enlace de GIF en `gif` para programar la publicación.');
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
  let progress;
  try {
    if (attachments.length) {
      progress = createProgressReporter(interaction, { qualityMode: 'auto' });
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
      content: `No se pudo programar: ${formatDownloadError(err.message)}`, embeds: [], components: [],
    }).catch(() => {});
    return;
  }

  await progress?.close();
  await interaction.editReply({ content: scheduleConfirmation(dueAt), embeds: [] }).catch(() => {});
}

module.exports = { data, execute };
