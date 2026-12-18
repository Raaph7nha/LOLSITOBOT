import {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import { syncUserRoles } from '../services/roleSyncService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { truncate } from '../utils/format.js';
import { escapeMarkdown } from '../utils/text.js';

/** Pausa entre miembros para no saturar Discord ni los rate limits de Riot. */
const SYNC_PAUSE_MS = 1000;

/**
 * `/sync-roles` (solo admins): sincroniza en secuencia (pausa de 1 s entre
 * miembros) los roles automáticos de rango y main de todos los vinculados.
 */
export const data = new SlashCommandBuilder()
  .setName('sync-roles')
  .setDescription('(Admin) Sincroniza los roles automáticos de rango y main de todos los vinculados')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  if (!interaction.guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({ content: 'Este comando es exclusivo de administradores.', flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const users = await context.database.listLinkedUsers();
  if (users.length === 0) {
    await interaction.editReply({ content: 'No hay cuentas vinculadas que sincronizar.' });
    return;
  }

  const succeeded: string[] = [];
  const failed: string[] = [];

  for (let i = 0; i < users.length; i += 1) {
    const user = users[i];
    if (!user) continue;
    const outcome = await syncUserRoles(context, user.discordId);
    if (outcome.ok) {
      const roles = [outcome.rankRole, outcome.lineRole, outcome.championRole].filter(Boolean);
      succeeded.push(
        `<@${user.discordId}>${roles.length > 0 ? ` → ${roles.map((r) => `\`${escapeMarkdown(r!)}\``).join(', ')}` : ''}`,
      );
    } else {
      failed.push(`<@${user.discordId}> · ${escapeMarkdown(truncate(outcome.note ?? 'error desconocido', 80))}`);
    }
    if (i < users.length - 1) await sleep(SYNC_PAUSE_MS);
  }

  const embed = new EmbedBuilder()
    .setColor(failed.length === 0 ? COLORS.win : COLORS.tilt)
    .setTitle('🔄 Sincronización de roles completada')
    .setDescription(
      [
        `✅ **Sincronizados (${succeeded.length}):**`,
        succeeded.length > 0 ? succeeded.join('\n') : '_nadie_',
        failed.length > 0
          ? `\n⚠️ **Con incidencias (${failed.length}):**\n${failed.join('\n')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .setFooter({ text: 'Rango más alto (Solo/Dúo y Flex) + main por maestría/línea' })
    .setTimestamp(new Date());

  await interaction.editReply({ embeds: [embed] });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const command: SlashCommand = { data, execute };