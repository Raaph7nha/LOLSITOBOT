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

  const usuarioObjetivo = interaction.options.getUser('usuario');
  const permisos = interaction.memberPermissions;
  const esAdmin = permisos?.has(PermissionFlagsBits.Administrator) ?? false;
  const puedeGestionarServidor = permisos?.has(PermissionFlagsBits.ManageGuild) ?? false;
  const puedeGestionarOtros = esAdmin || puedeGestionarServidor;

  // A otro miembro solo se le puede quitar el vínculo a quien tiene permisos de gestión.
  if (usuarioObjetivo && usuarioObjetivo.id !== interaction.user.id && !puedeGestionarOtros) {
    await interaction.editReply({
      content:
        'Solo puedes desvincular tu propia cuenta. Para desvincular a otro miembro se requiere el permiso *Administración* o *Gestionar servidor*.',
    });
    return;
  }

  const idDiscordObjetivo = usuarioObjetivo?.id ?? interaction.user.id;
  const desvinculado = await context.accounts.unlinkAccount(idDiscordObjetivo);

  if (!desvinculado) {
    await interaction.editReply({
      content: usuarioObjetivo
        ? `<@${usuarioObjetivo.id}> no tiene ninguna cuenta de Riot vinculada.`
        : 'No tienes ninguna cuenta de Riot vinculada. Usa `/vincular Nombre#TAG` para vincular una.',
    });
    return;
  }

  // Retira el rol de verificado (si está configurado y el miembro sigue en el guild).
  const roleId = context.config.verifiedRoleId;
  if (roleId && interaction.guild) {
    try {
      const miembro = await interaction.guild.members.fetch(idDiscordObjetivo);
      if (miembro.roles.cache.has(roleId)) {
        await miembro.roles.remove(roleId, 'Cuenta de Riot desvinculada vía /desvincular');
      }
    } catch (error) {
      // El miembro puede no estar en el guild o faltar jerarquía; no es fatal.
      logger.warn('No se pudo remover el rol de verificado al desvincular', {
        targetDiscordId: idDiscordObjetivo,
        roleId,
        error,
      });
    }
  }

  const riotId = `${escapeMarkdown(desvinculado.gameName)}#${escapeMarkdown(desvinculado.tagLine)}`;
  const esOtro = usuarioObjetivo !== null && usuarioObjetivo.id !== interaction.user.id;
  await interaction.editReply({
    content: esOtro
      ? `✅ Se desvinculó la cuenta **${riotId}** de <@${idDiscordObjetivo}>.`
      : `✅ Se desvinculó tu cuenta **${riotId}**. Puedes vincular otra con \`/vincular\` cuando quieras.`,
  });
}

export const command: SlashCommand = { data, execute };
