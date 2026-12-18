import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Collection,
  type Guild,
  type GuildMember,
  type MessageActionRowComponentBuilder,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { sendPersonalInviteDM } from '../utils/dmReminder.js';
import { escapeMarkdown } from '../utils/text.js';

/** Límite seguro por embed (el de Discord es 4096 caracteres). */
const MAX_DESCRIPTION_CHARS = 3_500;
/** Un menú desplegable de Discord admite como máximo 25 opciones. */
const MAX_SELECT_OPTIONS = 25;

type MemberCollection = Collection<string, GuildMember>;

export const data = new SlashCommandBuilder()
  .setName('sin-vincular')
  .setDescription('Muestra los miembros humanos del servidor que aún no han vinculado su cuenta de Riot')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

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
  // menú desplegable para elegir miembros específicos (hasta 25).
  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('sinvin_invite_all')
        .setLabel('Invitar a todos por DM')
        .setEmoji('📨')
        .setStyle(ButtonStyle.Primary),
    ),
  ];

  const unlinkedArr = [...unlinked.values()];
  if (unlinkedArr.length > 0 && unlinkedArr.length <= MAX_SELECT_OPTIONS) {
    components.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId('sinvin_select')
          .setPlaceholder('Selecciona miembros específicos…')
          .setMinValues(1)
          .setMaxValues(unlinkedArr.length)
          .addOptions(
            unlinkedArr.map((member) => ({
              label: member.displayName.slice(0, 100),
              value: member.id,
            })),
          ),
      ),
    );
  } else if (unlinkedArr.length > MAX_SELECT_OPTIONS) {
    summary.setFooter({
      text: `Más de ${MAX_SELECT_OPTIONS} pendientes: usa el botón para invitar a todos.`,
    });
  }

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

/** Manejador del menú desplegable de miembros específicos. */
export async function handleSelectInvite(
  interaction: StringSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  await inviteUnlinked(interaction, context, interaction.values);
}

async function inviteUnlinked(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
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
  let targets = [...unlinked.values()];
  if (selectedIds) {
    const selectedSet = new Set(selectedIds);
    targets = targets.filter((member) => selectedSet.has(member.id));
  }

  if (targets.length === 0) {
    await interaction.editReply({ content: 'No hay miembros a los que invitar.' });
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
      ]
        .filter(Boolean)
        .join('\n\n'),
    )
    .setTimestamp(new Date());

  await interaction.editReply({ embeds: [report] });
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
