const {
  SlashCommandBuilder,
  MessageFlags,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  EmbedBuilder,
} = require('discord.js');
const { parseAllowedUrl } = require('../config');
const { resolveProviderByUrl } = require('../providers');
const { downloadAndPrepare, listMediaChoices } = require('../services/downloader');
const { enqueue } = require('../services/jobQueue');
const { createProgressReporter } = require('../utils/progress');
const { normalizeQualityMode } = require('../services/compressor');
const { explainFailure } = require('../services/errorExplainer');
const { offerWatchParty } = require('../services/watchParty');
const { createJobAudit } = require('../utils/audit');
const { formatTimestamp } = require('../utils/logger');
const { requester, authorCard, mediaAttachment, spoilerLink } = require('../utils/publication');
const { nextMadridTime, scheduleConfirmation } = require('../utils/scheduleTime');
const {
  isInstagramMediaPost,
  mayBeInstagramCarousel,
} = require('../providers/instagram');

const CAROUSEL_TIMEOUT_MS = 120000;

const data = new SlashCommandBuilder()
  .setName('video')
  .setDescription(
    'Descarga un video (X, Reddit, YouTube, TikTok, Instagram, Facebook, Spotify) y lo envía aquí'
  )
  .addStringOption((option) =>
    option
      .setName('url')
      .setDescription('Enlace del video o track de Spotify')
      .setRequired(true)
  )
  .addBooleanOption((option) =>
    option
      .setName('descripcion')
      .setDescription('Incluye el texto del post (p. ej. el tuit) encima del vídeo')
      .setRequired(false)
  )
  .addBooleanOption((option) =>
    option
      .setName('spoiler')
      .setDescription('Envía el media como spoiler de Discord (contenido delicado)')
      .setRequired(false)
  )
  .addBooleanOption((option) =>
    option
      .setName('ver_juntos')
      .setDescription('Añade el botón 🍿 Ver juntos: una sala para verlo sincronizado con chat')
      .setRequired(false)
  )
  .addStringOption((option) =>
    option.setName('programar')
      .setDescription('Hora de envío (HH:mm), por ejemplo 20:30')
      .setMaxLength(5)
  );

/**
 * If the provider exposes a carousel, ask the invoking user which slide to download.
 * @returns {Promise<null | { playlistItem: number, mediaKind: 'video'|'photo' }>}
 */
async function promptCarouselChoice(interaction, choices) {
  if (!choices || !choices.isCarousel || !Array.isArray(choices.items) || choices.items.length <= 1) {
    return null;
  }

  const customId = `igcarousel:${interaction.id}`;
  const options = choices.items.slice(0, 25).map((item) => ({
    label: item.label.slice(0, 100),
    description: `${item.kind === 'video' ? 'Vídeo' : 'Foto'} · ${item.id}`.slice(0, 100),
    value: `${item.index}:${item.kind}`,
  }));

  const select = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder('Elige un elemento del carrusel (1, 2, 3…)')
    .addOptions(options);

  const row = new ActionRowBuilder().addComponents(select);
  const listPreview = choices.items
    .slice(0, 15)
    .map((item) => `**${item.index}.** ${item.kind === 'video' ? 'Vídeo' : 'Foto'}`)
    .join('\n');

  const embed = new EmbedBuilder()
    .setTitle('Carrusel de Instagram')
    .setDescription(
      [
        choices.title ? `**${choices.title}**` : null,
        `Hay **${choices.items.length}** elementos. Elige cuál quieres descargar:`,
        '',
        listPreview,
        choices.items.length > 15 ? `… y ${choices.items.length - 15} más` : null,
        '',
        `_Tienes ${Math.round(CAROUSEL_TIMEOUT_MS / 1000)}s para elegir._`,
      ]
        .filter(Boolean)
        .join('\n')
    );

  const message = await interaction.editReply({
    embeds: [embed],
    components: [row],
  });

  let selection;
  try {
    selection = await message.awaitMessageComponent({
      filter: (i) => i.user.id === interaction.user.id && i.customId === customId,
      time: CAROUSEL_TIMEOUT_MS,
    });
  } catch {
    await interaction.editReply({
      content: 'Tiempo agotado: no se eligió ningún elemento del carrusel.',
      embeds: [],
      components: [],
    });
    return false;
  }

  await selection.deferUpdate();
  const [indexRaw, kindRaw] = String(selection.values[0] || '').split(':');
  const playlistItem = Number(indexRaw);
  const mediaKind = kindRaw === 'photo' ? 'photo' : 'video';
  if (!Number.isFinite(playlistItem) || playlistItem < 1) {
    await interaction.editReply({
      content: 'Selección inválida del carrusel.',
      embeds: [],
      components: [],
    });
    return false;
  }

  await interaction.editReply({
    content: `Elemento **${playlistItem}** (${mediaKind === 'photo' ? 'foto' : 'vídeo'}) seleccionado. Preparando descarga…`,
    embeds: [],
    components: [],
  });

  return { playlistItem, mediaKind };
}

function postCaption(result, includeDescription) {
  if (!includeDescription || !result.caption) return '';
  return String(result.caption).replaceAll('`', "'").slice(0, 4096);
}

async function execute(interaction, { scheduledPosts } = {}) {
  const rawUrl = interaction.options.getString('url', true);
  const scheduledTime = interaction.options.getString('programar');
  const includeDescription = Boolean(interaction.options.getBoolean('descripcion'));
  const asSpoiler = Boolean(interaction.options.getBoolean('spoiler'));
  const watchTogether = Boolean(interaction.options.getBoolean('ver_juntos'));
  const flags = {
    descripcion: includeDescription, spoiler: asSpoiler, ver_juntos: watchTogether, programar: scheduledTime,
  };

  let url;
  let dueAt;
  try {
    url = parseAllowedUrl(rawUrl);
    if (scheduledTime != null) dueAt = nextMadridTime(scheduledTime, interaction.createdTimestamp);
  } catch (err) {
    createJobAudit({ command: 'video', interaction, url: rawUrl, flags }).reject('entrada_invalida', err.message);
    await interaction.reply({ content: err.message, flags: MessageFlags.Ephemeral });
    return;
  }

  const provider = resolveProviderByUrl(url);
  const qualityMode = normalizeQualityMode('auto');
  const author = requester(interaction, url);
  const audit = createJobAudit({ command: 'video', interaction, provider, url, flags });
  audit.received({ calidad: qualityMode });

  try {
    await interaction.deferReply(dueAt ? { flags: MessageFlags.Ephemeral } : undefined);
  } catch (err) {
    audit.fail('fallido', err, 'Discord no aceptó la respuesta inicial (interacción caducada).');
    return;
  }

  let carouselPick = null;
  if (provider && provider.id === 'instagram' && !isInstagramMediaPost(url)) {
    const content =
      'Ese enlace de Instagram no es un reel, post o carrusel. Pega el enlace del vídeo o la foto concreta.';
    audit.reject('instagram_no_es_post', content);
    await interaction.editReply({ content, embeds: [], components: [] });
    return;
  }

  if (
    provider &&
    provider.id === 'instagram' &&
    typeof provider.listMediaChoices === 'function' &&
    mayBeInstagramCarousel(url)
  ) {
    try {
      await interaction.editReply({ content: 'Analizando carrusel de Instagram…' });
      const choices = await listMediaChoices(url);
      if (choices && choices.isCarousel) {
        const pick = await promptCarouselChoice(interaction, choices);
        if (pick === false) {
          audit.reject('carrusel_sin_eleccion', 'No se eligió un elemento válido del carrusel.');
          return;
        }
        carouselPick = pick;
        if (pick) audit.annotate({ carrusel: `${pick.playlistItem}:${pick.mediaKind}` });
      }
    } catch (err) {
      // Never abort /video here: Restricted / rate-limit / login walls are recovered
      // later via provider.fetchFallbackMedia in the download pipeline.
      console.warn(
        `[video] carousel probe failed, continuing as single media: ${err && err.message ? err.message : err}`
      );
    }
  }

  const progress = createProgressReporter(interaction, {
    providerLabel: provider ? provider.label : '',
    qualityMode,
  });
  const traceId = interaction.id;
  let queueLogged = false;

  let result;
  try {
    result = await enqueue(
      async () => {
        const prepared = await downloadAndPrepare(url, {
          qualityMode,
          traceId,
          report: audit.media,
          deferHostedUpload: Boolean(dueAt),
          playlistItem: carouselPick ? carouselPick.playlistItem : undefined,
          mediaKind: carouselPick ? carouselPick.mediaKind : undefined,
          includeDescription,
          onProgress: (percent, stage) => {
            audit.markStage(stage === 'upload' ? 'r2Upload' : stage);
            return progress.update(percent, stage);
          },
        });
        if (!dueAt) return prepared;
        try {
          await scheduledPosts.schedule({
            id: traceId, guildId: interaction.guildId, channelId: interaction.channelId,
            dueAt, author, text: postCaption(prepared, includeDescription), spoiler: asSpoiler,
            requestedBy: { id: interaction.user.id, username: interaction.user.username },
          }, prepared);
        } finally {
          prepared.cleanup();
        }
      },
      {
        onQueued: (info) => {
          // Only show queue UI if someone is ahead
          if (info.position > 0) {
            progress.setQueued(info).catch(() => {});
            if (!queueLogged) audit.queued(info.position);
            queueLogged = true;
          }
        },
        onStart: () => {
          audit.markStage('metadata');
          progress.force(1, 'metadata').catch(() => {});
        },
      }
    );
  } catch (err) {
    await progress.close();
    const message = await explainFailure(err, { provider: provider?.label, stage: audit.stage, audit });
    audit.fail('fallido', err, message);
    const content = `No se pudo descargar el media:\n${message}`;
    try {
      await interaction.editReply({ content, embeds: [], components: [] });
    } catch {
      if (!dueAt) await interaction.channel.send({ content }).catch(() => {});
    }
    return;
  }

  if (dueAt) {
    audit.succeed('programado', { publicacion: formatTimestamp(new Date(dueAt)) });
    await progress.close();
    await interaction.editReply({
      content: scheduleConfirmation(dueAt), embeds: [], components: [],
    }).catch(() => {});
    return;
  }

  try {
    audit.markStage('discord');
    await progress.force(98, 'upload');

    // Delete progress reply, then send standalone channel messages (not followUp).
    await progress.close();
    await interaction.deleteReply().catch(() => {});

    const requesterEmbed = authorCard(author, postCaption(result, includeDescription));

    // Card first (username · 🔗 ± caption), then media.
    // Use channel.send (not interaction followUp) so delivery survives expired tokens.
    const channel = interaction.channel;
    if (!channel || typeof channel.send !== 'function') {
      throw new Error('No hay canal para enviar el media.');
    }

    await channel.send({ embeds: [requesterEmbed] });
    console.log(
      `[video] card sent platform=${result.platform} delivery=${result.delivery || 'attachment'} bytes=${result.sizeBytes || 0}`
    );

    let mediaMessage;
    if (result.delivery === 'r2' && result.publicUrl) {
      // Bare MP4 URL → Discord unfurls the inline player.
      // Spoiler-tag the URL when requested (attachment spoiler only works for files).
      const content = spoilerLink(result.publicUrl, asSpoiler);
      mediaMessage = await channel.send({ content });
      console.log(`[video] r2 link sent ${result.publicUrl}`);
    } else {
      const attachment = mediaAttachment(result.filePath, `${result.platform}-${Date.now()}`, asSpoiler);
      mediaMessage = await channel.send({ files: [attachment] });
      console.log(`[video] attachment sent ${attachment.name} bytes=${result.sizeBytes || 0}`);
    }
    const watching = watchTogether && await offerWatchParty(mediaMessage, {
      result,
      requesterName: author.name.replace(/ · 🔗$/, ''),
      avatarUrl: author.iconURL,
      sourceUrl: url,
      spoiler: asSpoiler,
    });
    if (watching) audit.annotate({ ver_juntos: 'si' });
    audit.succeed('enviado');
  } catch (err) {
    await progress.close();
    const message = await explainFailure(err || new Error('Error al enviar el archivo.'), {
      provider: provider?.label, stage: audit.stage, audit,
    });
    audit.fail('envio_fallido', err, message);
    const errorText = `Descarga OK pero falló el envío:\n${message.slice(0, 1500)}`;
    try {
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: errorText });
      } else {
        await interaction.followUp({ content: errorText }).catch(async () => {
          await interaction.channel.send({ content: errorText });
        });
      }
    } catch {
      await interaction.channel.send({ content: errorText }).catch(() => {});
    }
  } finally {
    if (result && typeof result.cleanup === 'function') {
      result.cleanup();
    }
  }
}

module.exports = { data, execute };
