import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  UserSelectMenuBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Collection,
  type Guild,
  type GuildMember,
  type MessageActionRowComponentBuilder,
  type User,
  type UserSelectMenuInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { sendPersonalInviteDM } from '../utils/dmReminder.js';
import { escapeMarkdown } from '../utils/text.js';

/** Límite seguro por embed (el de Discord es 4096 caracteres). */
const MAX_DESCRIPTION_CHARS = 3_500;
/** Máximo de miembros seleccionables a la vez en el menú desplegable de usuarios. */
const MAX_SELECT_VALUES = 10;

type MemberCollection = Collection<string, GuildMember>;

export const data = new SlashCommandBuilder()
  .setName('sin-vincular')
  .setDescription('Muestra los miembros humanos del servidor que aún no han vinculado su cuenta de Riot')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addUserOption((option) =>
    option
      .setName('usuario')
      .setDescription('Envía de inmediato la invitación por DM a este miembro (opcional)')
      .setRequired(false),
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

  // Opción directa: /sin-vincular usuario:@alguien → invitación inmediata por DM,
  // sin necesidad de abrir menús.
  const targetUser = interaction.options.getUser('usuario');
  if (targetUser) {
    await inviteSingleUser(interaction, guild, context, targetUser);
    return;
  }

  const { humans, unlinked } = await fetchUnlinked(guild, context);

  if (unlinked.size === 0) {
    await interaction.editReply({
      content: '✅ Todos los miembros humanos del servidor ya tienen su cuenta de Riot vinculada.',
    });
    return;
  }

  const header = [
    `Hay ${unlinked.size} ${unlinked.size === 1 ? 'miembro' : 'miembros'} sin cuenta de Riot registrada en la base de datos.`,
    'Recuérdaselo: deben usar `/vincular Nombre#TAG` para desbloquear el resto del servidor.',
  ].join('\n');

  const lines = [...unlinked.values()].map(
    (member) => `- <@${member.id}> · ${escapeMarkdown(member.displayName)}`,
  );
  const chunks = chunkLines(lines, MAX_DESCRIPTION_CHARS - header.length - 1);

  const summary = new EmbedBuilder()
    .setColor(COLORS.tilt)
    .setTitle('🔗 Miembros sin vincular')
    .setDescription(`${header}\n${chunks[0] ?? ''}`)
    .setFooter({
      text: `Miembros humanos revisados: ${humans.size} · Base de datos: PostgreSQL`,
    })
    .setTimestamp(new Date());

  // Componentes interactivos (efímeros para el admin): botón «invitar a todos» +
  // menú de usuarios (funciona con servidores de cualquier tamaño, sin el límite de
  // 25 opciones de los menús de texto) para invitar a 1 o varios miembros específicos.
  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('sinvin_invite_all')
        .setLabel('Invitar a todos por DM')
        .setEmoji('📨')
        .setStyle(ButtonStyle.Primary),
    ),
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new UserSelectMenuBuilder()
        .setCustomId('sin_vincular_select')
        .setPlaceholder('Selecciona 1 o varios miembros para invitar...')
        .setMinValues(1)
        .setMaxValues(MAX_SELECT_VALUES),
    ),
  ];

  await interaction.editReply({ embeds: [summary], components });

  for (const chunk of chunks.slice(1)) {
    await interaction.followUp({
      embeds: [new EmbedBuilder().setColor(COLORS.neutral).setDescription(chunk)],
      flags: MessageFlags.Ephemeral,
    });
  }
}

/** Manejador del botón «Invitar a todos por DM». */
export async function handleInviteAll(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  await inviteUnlinked(interaction, context, null);
}

/** Manejador del menú desplegable de usuarios (selección específica). */
export async function handleSelectInvite(
  interaction: UserSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  await inviteUnlinked(interaction, context, interaction.values);
}

async function inviteUnlinked(
  interaction: ButtonInteraction | UserSelectMenuInteraction,
  context: BotContext,
  selectedIds: readonly string[] | null,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'Esto solo puede usarse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const { unlinked } = await fetchUnlinked(guild, context);
  let targets: GuildMember[] = [];
  const skipped: string[] = [];

  if (selectedIds) {
    // Filtra los IDs elegidos contra los que SIGUEN sin vincular (puede que alguien
    // se haya vinculado entre que se abrió el menú y se hizo la selección).
    for (const id of selectedIds) {
      const member = unlinked.get(id);
      if (member) targets.push(member);
      else skipped.push(`<@${id}>`);
    }
  } else {
    targets = [...unlinked.values()];
  }

  if (targets.length === 0) {
    await interaction.editReply({
      content:
        skipped.length > 0
          ? `No hay miembros a los que invitar (omitidos: ${skipped.join(', ')} — ya vinculados o bots).`
          : 'No hay miembros a los que invitar.',
    });
    return;
  }

  const sent: string[] = [];
  const closed: string[] = [];
  for (const member of targets) {
    const ok = await sendPersonalInviteDM(member);
    if (ok) sent.push(member.displayName);
    else closed.push(member.displayName);
  }

  const report = new EmbedBuilder()
    .setColor(sent.length > 0 ? COLORS.win : COLORS.tilt)
    .setTitle('📨 Invitaciones por DM')
    .setDescription(
      [
        sent.length > 0
          ? `✅ **Enviadas (${sent.length}):**\n${sent.map((n) => `• ${escapeMarkdown(n)}`).join('\n')}`
          : '',
        closed.length > 0
          ? `⚠️ **DMs cerrados (${closed.length}):**\n${closed.map((n) => `• ${escapeMarkdown(n)}`).join('\n')}`
          : '',
        skipped.length > 0
          ? `ℹ️ **Omitidos (${skipped.length}):** ya vinculados o bots → ${skipped.join(', ')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    )
    .setTimestamp(new Date());

  await interaction.editReply({ embeds: [report] });
}

/** Invitación inmediata a un usuario concreto (opción `usuario` del comando). */
async function inviteSingleUser(
  interaction: ChatInputCommandInteraction,
  guild: Guild,
  context: BotContext,
  user: User,
): Promise<void> {
  let member: GuildMember;
  try {
    member = await guild.members.fetch(user.id);
  } catch {
    await interaction.editReply({ content: '⚠️ Ese usuario no está en el servidor.' });
    return;
  }
  if (member.user.bot) {
    await interaction.editReply({ content: '⚠️ No se pueden enviar invitaciones a bots.' });
    return;
  }

  const linkedDiscordIds = new Set(
    (await context.database.listLinkedUsers()).map((linked) => linked.discordId),
  );
  if (linkedDiscordIds.has(member.id)) {
    await interaction.editReply({
      content: `ℹ️ **${escapeMarkdown(member.displayName)}** ya tiene su cuenta de Riot vinculada.`,
    });
    return;
  }

  const ok = await sendPersonalInviteDM(member);
  if (ok) {
    await interaction.editReply({
      content: `✅ Invitación enviada por DM a **${escapeMarkdown(member.displayName)}**. Solo tiene que responder al DM con su Riot ID (\`Nombre#TAG\`).`,
    });
  } else {
    await interaction.editReply({
      content: `⚠️ No pude enviar el DM a **${escapeMarkdown(member.displayName)}**: tiene los DMs cerrados o Discord rechazó el envío.`,
    });
  }
}

async function fetchUnlinked(
  guild: Guild,
  context: BotContext,
): Promise<{ humans: MemberCollection; unlinked: MemberCollection }> {
  const members = await guild.members.fetch();
  const humans = members.filter((member) => !member.user.bot);
  const linkedUsers = await context.database.listLinkedUsers();
  const linkedDiscordIds = new Set(linkedUsers.map((user) => user.discordId));
  const unlinked = humans.filter((member) => !linkedDiscordIds.has(member.id));
  return { humans, unlinked };
}

/** agrupa líneas en trozos que caben en maxChars dentro de la descripción de un embed */
function chunkLines(lines: readonly string[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    if (current.length > 0 && current.length + line.length + 1 > maxChars) {
      chunks.push(current);
      current = '';
    }
    current += current.length > 0 ? `\n${line}` : line;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export const command: SlashCommand = { data, execute };