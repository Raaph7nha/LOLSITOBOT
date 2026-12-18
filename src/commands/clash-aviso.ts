import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { ClashEvent, ClashSignup } from '../types/app.js';
import { logger } from '../utils/logger.js';
import { formatBogotaDateTime, parseBogotaDateTime } from '../utils/time.js';
import { escapeMarkdown } from '../utils/text.js';

/**
 * `/clash-aviso`: aviso de Clash en el hub de eventos (canal fijo) con botones
 * **Voy** / **Suplente** / **Paso**. Los recordatorios (24 h y 1 h antes, hora
 * America/Bogota) los envía el worker scheduler (job `clash`).
 */
export const data = new SlashCommandBuilder()
  .setName('clash-aviso')
  .setDescription('(Admins) Crea un aviso de Clash con inscripción Voy/Suplente en el hub de eventos')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addStringOption((option) =>
    option
      .setName('titulo')
      .setDescription('Título del clash (p. ej. "Clash de amigos — Sábado")')
      .setRequired(true)
      .setMaxLength(100),
  )
  .addStringOption((option) =>
    option
      .setName('inicio')
      .setDescription('Inicio en hora Colombia: AAAA-MM-DD HH:MM (o ISO con zona)')
      .setRequired(true),
  )
  .addStringOption((option) =>
    option
      .setName('descripcion')
      .setDescription('Detalles: formato, horario interno, notas…')
      .setMaxLength(500),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'Este comando solo puede usarse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({
      content: 'Este comando es exclusivo de administradores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const title = interaction.options.getString('titulo', true).trim();
  const description = interaction.options.getString('descripcion')?.trim() || null;
  const inicioRaw = interaction.options.getString('inicio', true);
  const startsMs = parseBogotaDateTime(inicioRaw);

  if (startsMs === null) {
    await interaction.editReply({
      content:
        '❌ No entendí la fecha de inicio. Usa el formato `AAAA-MM-DD HH:MM` en hora Colombia (p. ej. `2026-12-20 21:00`).',
    });
    return;
  }
  if (startsMs <= Date.now()) {
    await interaction.editReply({
      content: '❌ El inicio debe ser en el futuro. Revisa la fecha/hora (hora Colombia).',
    });
    return;
  }

  const hubChannelId = context.config.eventsHubChannelId;
  const channel = await context.client.channels.fetch(hubChannelId).catch(() => null);
  if (!channel || !channel.isSendable()) {
    await interaction.editReply({
      content: `❌ No puedo publicar en el hub de eventos (<#${hubChannelId}>). Revisa que el bot tenga acceso al canal.`,
    });
    return;
  }

  const eventId = await context.database.createClashEvent({
    title,
    description,
    channelId: hubChannelId,
    startsAt: new Date(startsMs).toISOString(),
    createdBy: interaction.user.id,
  });

  const embed = buildClashEmbed(
    {
      id: eventId,
      title,
      description,
      channelId: hubChannelId,
      messageId: null,
      startsAt: new Date(startsMs).toISOString(),
      createdBy: interaction.user.id,
      status: 'abierto',
      reminder24hSent: false,
      reminder1hSent: false,
      createdAt: new Date().toISOString(),
    },
    [],
  );

  const message = await channel.send({ embeds: [embed], components: buildClashButtons(eventId) });
  await context.database.setClashEventMessageId(eventId, message.id);

  await interaction.editReply({
    content: `✅ Aviso de Clash creado en <#${hubChannelId}>. Inicio: **${formatBogotaDateTime(startsMs)}** (hora Colombia). Recordatorios automáticos 24 h y 1 h antes.`,
  });
}

// ── Embed + botones ─────────────────────────────────────────────────────────

export function buildClashEmbed(event: ClashEvent, signups: readonly ClashSignup[]): EmbedBuilder {
  const starters = signups.filter((signup) => signup.role === 'voy');
  const substitutes = signups.filter((signup) => signup.role === 'suplente');

  const lines = [
    `🕘 **Inicio:** ${formatBogotaDateTime(Date.parse(event.startsAt))} (hora Colombia)`,
  ];
  if (event.description) {
    lines.push(`📝 ${escapeMarkdown(event.description)}`);
  }
  lines.push('');
  lines.push(`✅ **Titulares (${starters.length})**`);
  lines.push(
    starters.length > 0
      ? starters.map((signup) => `• <@${signup.discordId}>`).join('\n')
      : '_Nadie apuntado todavía. ¡Sé el primero con **Voy**!_',
  );
  lines.push('');
  lines.push(`🔄 **Suplentes (${substitutes.length})**`);
  lines.push(
    substitutes.length > 0
      ? substitutes.map((signup) => `• <@${signup.discordId}>`).join('\n')
      : '_Sin suplentes por ahora._',
  );

  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(`⚔️ ${event.title}`)
    .setDescription(lines.join('\n'))
    .setFooter({ text: `Clash #${event.id} · Apúntate con los botones` })
    .setTimestamp(new Date(event.startsAt));
  if (event.status === 'cerrado') embed.setColor(COLORS.neutral);
  return embed;
}

function buildClashButtons(eventId: number): ActionRowBuilder<ButtonBuilder>[] {
  const row = (customId: string, label: string, emoji: string, style: ButtonStyle) =>
    new ButtonBuilder()
      .setCustomId(`clash:${customId}:${eventId}`)
      .setLabel(label)
      .setEmoji(emoji)
      .setStyle(style);

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      row('voy', 'Voy', '✅', ButtonStyle.Success),
      row('suplente', 'Suplente', '🔄', ButtonStyle.Secondary),
      row('paso', 'Paso', '🚪', ButtonStyle.Danger),
    ),
  ];
}

// ── Botones Voy / Suplente / Paso ───────────────────────────────────────────

/** Enrutador de los botones `clash:voy:<id>`, `clash:suplente:<id>`, `clash:paso:<id>`. */
export async function handleClashButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const [, action, idText] = interaction.customId.split(':');
  const eventId = Number(idText);
  if (!Number.isInteger(eventId) || eventId <= 0) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  const event = await context.database.getClashEvent(eventId);
  if (!event || event.status === 'cerrado') {
    await interaction.reply({
      content: '⚠️ Este aviso de Clash ya no está activo (cerrado o inexistente).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const userId = interaction.user.id;
  if (action === 'paso') {
    await context.database.removeClashSignup(eventId, userId);
    await refreshClashEmbed(context, event);
    await interaction.reply({
      content: '🚪 Has salido del clash. Si cambias de opinión, vuelve a apuntarte.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action !== 'voy' && action !== 'suplente') {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  await context.database.upsertClashSignup(eventId, userId, action);
  await refreshClashEmbed(context, event);
  await interaction.reply({
    content:
      action === 'voy'
        ? '✅ ¡Anotado como **titular**! Te recordaremos 24 h y 1 h antes del clash.'
        : '🔄 Anotado como **suplente**. Entrarás si alguien no puede.',
    flags: MessageFlags.Ephemeral,
  });
}

/** Vuelve a pintar el embed del aviso en el hub tras un cambio de inscripciones. */
async function refreshClashEmbed(context: BotContext, event: ClashEvent): Promise<void> {
  if (!event.messageId) return;
  try {
    const channel = await context.client.channels.fetch(event.channelId);
    if (!channel || !channel.isTextBased()) return;
    const message = await channel.messages.fetch(event.messageId);
    const signups = await context.database.listClashSignups(event.id);
    await message.edit({
      embeds: [buildClashEmbed(event, signups)],
      components: buildClashButtons(event.id),
    });
  } catch (error) {
    logger.warn('No se pudo actualizar el embed del clash', { eventId: event.id, error });
  }
}

export const command: SlashCommand = { data, execute };