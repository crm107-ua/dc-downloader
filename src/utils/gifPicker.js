const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, LabelBuilder,
  ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { CREDIT, gifImageUrl, searchGifs } = require('../services/gifCatalog');

const PAGE_SIZE = 5;
const SESSION_MS = 180000;
const QUERY_LIMIT = 80;
const CLOSED = { embeds: [], components: [] };

function searchModal(customId, query) {
  const input = new TextInputBuilder()
    .setCustomId('query').setStyle(TextInputStyle.Short).setMaxLength(QUERY_LIMIT)
    .setPlaceholder('Por ejemplo, gato, aplausos o cumpleaños').setRequired(false);
  if (query) input.setValue(query);
  return new ModalBuilder().setCustomId(customId).setTitle('Buscar GIF')
    .addLabelComponents(new LabelBuilder().setLabel('Qué quieres buscar').setTextInputComponent(input));
}

async function pickGif(interaction, initialQuery) {
  const expires = Date.now() + SESSION_MS;
  const key = `gif:${interaction.id}`;
  let query = initialQuery;
  let page = 0;
  let view = 0;

  while (Date.now() < expires) {
    const matches = searchGifs(query);
    const start = page * PAGE_SIZE;
    const results = matches.slice(start, start + PAGE_SIZE);
    const pages = Math.ceil(matches.length / PAGE_SIZE);
    const prefix = `${key}:${view++}:`;
    const action = (name) => `${prefix}${name}`;
    const entries = results.map(({ id, label }, index) => ({ id, title: `${start + index + 1}. ${label}` }));
    const components = [];
    if (entries.length) {
      const menu = new StringSelectMenuBuilder().setCustomId(action('select')).setPlaceholder('Elige un GIF')
        .addOptions(entries.map(({ id, title }) => ({ value: id, label: title })));
      components.push(new ActionRowBuilder().addComponents(menu));
    }
    const buttons = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(action('search')).setStyle(ButtonStyle.Primary).setLabel('Buscar GIF'),
    );
    if (pages > 1) {
      buttons.addComponents(
        new ButtonBuilder().setCustomId(action('prev')).setStyle(ButtonStyle.Secondary)
          .setLabel('Anterior').setDisabled(page === 0),
        new ButtonBuilder().setCustomId(action('next')).setStyle(ButtonStyle.Secondary)
          .setLabel('Siguiente').setDisabled(page + 1 >= pages),
      );
    }
    buttons.addComponents(
      new ButtonBuilder().setCustomId(action('cancel')).setStyle(ButtonStyle.Secondary).setLabel('Cancelar'),
    );
    components.push(buttons);

    const message = await interaction.editReply({
      content: entries.length
        ? `Elige un GIF para programar. Página ${page + 1} de ${pages}.\n-# ${CREDIT}`
        : 'No hay GIF para esa búsqueda. Prueba con «gato», «aplausos» o «cumpleaños».',
      embeds: entries.map(({ id, title }) => new EmbedBuilder().setTitle(title).setThumbnail(gifImageUrl(id))),
      components,
    });
    const filter = (input) => input.user.id === interaction.user.id && input.customId.startsWith(prefix);
    let choice;
    try {
      choice = await message.awaitMessageComponent({ filter, time: Math.max(1, expires - Date.now()) });
    } catch (err) {
      if (err.code !== 'InteractionCollectorError') throw err;
      break;
    }

    if (choice.customId === action('search')) {
      const modalId = action('modal');
      await choice.showModal(searchModal(modalId, query));
      const [modal] = await Promise.all([
        choice.awaitModalSubmit({
          filter: (input) => filter(input) && input.customId === modalId,
          time: Math.max(1, expires - Date.now()),
        }).catch((err) => {
          if (err.code !== 'InteractionCollectorError') throw err;
          return null;
        }),
        interaction.editReply({ ...CLOSED, content: 'Completa la búsqueda para volver al selector.' }),
      ]);
      if (!modal) break;
      await modal.deferUpdate();
      query = modal.fields.getTextInputValue('query').trim();
      page = 0;
      continue;
    }

    await choice.deferUpdate();
    if (choice.customId === action('cancel')) {
      await interaction.editReply({ ...CLOSED, content: 'Programación cancelada.' });
      return null;
    }
    if (choice.customId === action('select')) {
      const entry = entries.find(({ id }) => id === choice.values[0]);
      if (entry) {
        await interaction.editReply({ ...CLOSED, content: 'GIF seleccionado. Preparando la publicación…' });
        return entry.id;
      }
    }
    if (choice.customId === action('prev') && page > 0) page -= 1;
    if (choice.customId === action('next') && page + 1 < pages) page += 1;
  }

  await interaction.editReply({ ...CLOSED, content: 'El selector ha caducado. Ejecuta /programar para volver a elegir el GIF.' });
  return null;
}

module.exports = { pickGif, QUERY_LIMIT };
