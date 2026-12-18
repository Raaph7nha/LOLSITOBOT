import {
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { buildLinkEmbed } from '../embeds/linkEmbed.js';
import { syncUserRolesAsync } from '../services/roleSyncService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { ensureVerifiedRole } from '../utils/roles.js';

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

  // Roles automáticos de rango/main tras vincular (fire-and-forget, no bloquea).
  syncUserRolesAsync(context, interaction.user.id, 'vinculación vía /vincular');

  let roleNote = '';
  const member = interaction.member;
  const roleId = context.config.verifiedRoleId;
  if (roleId && member instanceof GuildMember) {
    const assigned = await ensureVerifiedRole(
      member,
      roleId,
      'Cuenta de Riot vinculada vía /vincular',
    );
    if (!assigned) {
      roleNote =
        '⚠️ Tu cuenta quedó vinculada, pero no pude asignarte el rol de verificado. Avisa a un administrador (revisa el permiso "Gestionar roles" y que el rol esté por debajo del rol más alto del bot).';
    }
  }
  await interaction.editReply({ embeds: [embed], content: roleNote || undefined });
}

export const command: SlashCommand = { data, execute };
