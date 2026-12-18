import {
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { escapeMarkdown } from '../utils/text.js';

export const data = new SlashCommandBuilder()
  .setName('desvincular')
  .setDescription('Elimina el vínculo entre tu cuenta de Riot y tu usuario de Discord')
  .addUserOption((option) =>
    option
      .setName('usuario')
      .setDescription('Miembro a desvincular (requiere Administración o Gestionar servidor)')
      .setRequired(false),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const targetUser = interaction.options.getUser('usuario');
  const permissions = interaction.memberPermissions;
  const isAdmin = permissions?.has(PermissionFlagsBits.Administrator) ?? false;
  const canManageGuild = permissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
  const canManageOthers = isAdmin || canManageGuild;

  // A otro miembro solo se le puede quitar el vínculo a quien tiene permisos de gestión.
  if (targetUser && targetUser.id !== interaction.user.id && !canManageOthers) {
    await interaction.editReply({
      content:
        'Solo puedes desvincular tu propia cuenta. Para desvincular a otro miembro se requiere el permiso *Administración* o *Gestionar servidor*.',
    });
    return;
  }

  const targetDiscordId = targetUser?.id ?? interaction.user.id;
  const removed = await context.accounts.unlinkAccount(targetDiscordId);

  if (!removed) {
    await interaction.editReply({
      content: targetUser
        ? `<@${targetUser.id}> no tiene ninguna cuenta de Riot vinculada.`
        : 'No tienes ninguna cuenta de Riot vinculada. Usa `/vincular Nombre#TAG` para vincular una.',
    });
    return;
  }

  // Retira el rol de verificado (si está configurado y el miembro sigue en el guild).
  const roleId = context.config.verifiedRoleId;
  if (roleId && interaction.guild) {
    try {
      const member = await interaction.guild.members.fetch(targetDiscordId);
      if (member.roles.cache.has(roleId)) {
        await member.roles.remove(roleId, 'Cuenta de Riot desvinculada vía /desvincular');
      }
    } catch (error) {
      // El miembro puede no estar en el guild o faltar jerarquía; no es fatal.
      logger.warn('No se pudo remover el rol de verificado al desvincular', {
        targetDiscordId,
        roleId,
        error,
      });
    }
  }

  const riotId = `${escapeMarkdown(removed.gameName)}#${escapeMarkdown(removed.tagLine)}`;
  const isOther = targetUser !== null && targetUser.id !== interaction.user.id;
  await interaction.editReply({
    content: isOther
      ? `✅ Se desvinculó la cuenta **${riotId}** de <@${targetDiscordId}>.`
      : `✅ Se desvinculó tu cuenta **${riotId}**. Puedes vincular otra con \`/vincular\` cuando quieras.`,
  });
}

export const command: SlashCommand = { data, execute };
