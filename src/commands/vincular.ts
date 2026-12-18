import {
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { buildLinkEmbed } from '../embeds/linkEmbed.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';

export const data = new SlashCommandBuilder()
  .setName('vincular')
  .setDescription('Vincula tu cuenta de Riot con tu usuario de Discord')
  .addStringOption((option) =>
    option
      .setName('riot_id')
      .setDescription('Riot ID en formato Nombre#TAG')
      .setRequired(true)
      .setMaxLength(24),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const riotId = interaction.options.getString('riot_id', true);
  const result = await context.accounts.linkAccount(interaction.user.id, riotId);
  const embed = await buildLinkEmbed(result, context.ddragon);

  const roleNote = await assignVerifiedRole(interaction, context);
  await interaction.editReply({ embeds: [embed], content: roleNote || undefined });
}

/**
 * Asigna el rol de verificado (si VERIFIED_ROLE_ID está configurado).
 * Un fallo aquí no deshace el vínculo: la cuenta ya quedó registrada en SQLite.
 */
async function assignVerifiedRole(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<string> {
  const roleId = context.config.verifiedRoleId;
  if (!roleId) return '';

  const member = interaction.member;
  if (!(member instanceof GuildMember)) return '';

  try {
    if (!member.roles.cache.has(roleId)) {
      await member.roles.add(roleId, 'Cuenta de Riot vinculada vía /vincular');
    }
    return '';
  } catch (error) {
    logger.warn('No se pudo asignar el rol de verificado tras /vincular', {
      userId: interaction.user.id,
      guildId: interaction.guildId,
      roleId,
      error,
    });
    return '⚠️ Tu cuenta quedó vinculada, pero no pude asignarte el rol de verificado. Avisa a un administrador (revisa el permiso "Gestionar roles" y que el rol esté por debajo del rol más alto del bot).';
  }
}

export const command: SlashCommand = { data, execute };
