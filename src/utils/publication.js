const path = require('node:path');
const { AttachmentBuilder, EmbedBuilder } = require('discord.js');

function requester(interaction, url) {
  const name = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
  const iconURL = typeof interaction.member?.displayAvatarURL === 'function'
    ? interaction.member.displayAvatarURL({ size: 64 })
    : interaction.user.displayAvatarURL({ size: 64 });
  return { name: url ? `${name} · 🔗` : name, iconURL, ...(url ? { url } : {}) };
}

function authorCard(author, text) {
  const card = new EmbedBuilder().setColor(0x2b2d31).setAuthor(author);
  if (text) card.setDescription(text);
  return card;
}

function mediaAttachment(filePath, name, spoiler) {
  const attachment = new AttachmentBuilder(filePath, { name: name + path.extname(filePath) });
  if (spoiler) attachment.setSpoiler(true);
  return attachment;
}

function spoilerLink(url, spoiler) {
  return spoiler ? `||${url}||` : url;
}

module.exports = { requester, authorCard, mediaAttachment, spoilerLink };
