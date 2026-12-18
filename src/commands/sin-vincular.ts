import {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { sendLinkReminderDM } from '../utils/dmReminder.js';
import { escapeMarkdown } from '../utils/text.js';

/** Límite seguro por embed (el de Discord es 4096 caracteres). */
const MAX_DESCRIPTION_CHARS = 3_500;

export const data = new SlashCommandBuilder()
  .setName('sin-vincular')
  .setDescription('Muestra los miembros humanos del servidor que aún no han vinculado su cuenta de Riot')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addBooleanOption((option) =>
    option
      .setName('notificar_dm')
      .setDescription('Envía por DM un recordatorio de vinculación a los miembros pendientes')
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

  const members = await guild.members.fetch();
  const humans = members.filter((member) => !member.user.bot);
  const linkedUsers = await context.database.listLinkedUsers();
  const linkedDiscordIds = new Set(linkedUsers.map((user) => user.discordId));
  const unlinked = humans.filter((member) => !linkedDiscordIds.has(member.id));

  if (unlinked.size === 0) {
    await interaction.editReply({
      content: '✅ Todos los miembros humanos del servidor ya tienen su cuenta de Riot vinculada.',
    });
    return;
  }

  // Opcional: enviar por DM el recordatorio de vinculación a los miembros pendientes.
  const notifyDm = interaction.options.getBoolean('notificar_dm') ?? false;
  const headerLines = [
    `Hay ${unlinked.size} ${unlinked.size === 1 ? 'miembro' : 'miembros'} sin cuenta de Riot registrada en la base de datos.`,
    'Recuérdaselo: deben usar `/vincular Nombre#TAG` para desbloquear el resto del servidor.',
  ];
  if (notifyDm) {
    let sent = 0;
    let closed = 0;
    for (const member of unlinked.values()) {
      const ok = await sendLinkReminderDM(member);
      if (ok) sent += 1;
      else closed += 1;
    }
    headerLines.push(
      `📩 Recordatorios por DM enviados: **${sent}** · con DMs cerrados: **${closed}**`,
    );
  }
  const header = headerLines.join('\n');

  const lines = [...unlinked.values()].map(
    (member) => `- <@${member.id}> · ${escapeMarkdown(member.displayName)}`,
  );

  // El primer embed lleva el encabezado del resumen; se le resta espacio al trocear.
  const chunks = chunkLines(lines, MAX_DESCRIPTION_CHARS - header.length - 1);

  const summary = new EmbedBuilder()
    .setColor(COLORS.tilt)
    .setTitle('🔗 Miembros sin vincular')
    .setDescription(`${header}\n${chunks[0] ?? ''}`)
    .setFooter({
      text: `Miembros humanos revisados: ${humans.size} · Base de datos: PostgreSQL`,
    })
    .setTimestamp(new Date());

  await interaction.editReply({ embeds: [summary] });

  for (const chunk of chunks.slice(1)) {
    await interaction.followUp({
      embeds: [new EmbedBuilder().setColor(COLORS.neutral).setDescription(chunk)],
      flags: MessageFlags.Ephemeral,
    });
  }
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
