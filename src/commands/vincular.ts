import {
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type User,
} from 'discord.js';
import { buildLinkEmbed } from '../embeds/linkEmbed.js';
import { sendLinkConfirmationDm } from '../services/linkNotificationService.js';
import { syncUserRolesAsync } from '../services/roleSyncService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { ensureVerifiedRole } from '../utils/roles.js';
import { escapeMarkdown } from '../utils/text.js';

export const data = new SlashCommandBuilder()
  .setName('vincular')
  .setDescription('Vincula tu cuenta de Riot con tu usuario de Discord')
  .addStringOption((option) =>
    option
      .setName('riot_id')
      .setDescription('Riot ID en formato Nombre#TAG')
      .setRequired(true)
      .setMaxLength(24),
  )
  .addUserOption((option) =>
    option
      .setName('usuario')
      .setDescription('Admin: vincula la Riot ID de otro miembro (requiere Administración)')
      .setRequired(false),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const riotId = interaction.options.getString('riot_id', true);
  const targetUser = interaction.options.getUser('usuario');

  // Vinculación administrativa: `usuario` apunta a un miembro distinto del
  // ejecutor. Solo administradores, y jamás sobre bots.
  if (targetUser && targetUser.id !== interaction.user.id) {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      await interaction.reply({
        content:
          '❌ Solo los administradores pueden vincular la cuenta de Riot de otro miembro. Para vincular la tuya, ejecuta `/vincular` sin la opción `usuario`.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (targetUser.bot) {
      await interaction.reply({
        content: '❌ No se pueden vincular cuentas de Riot a bots.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await linkForAnotherMember(interaction, context, riotId, targetUser);
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await context.accounts.linkAccount(
    interaction.user.id,
    riotId,
    interaction.user.id,
  );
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

  // DM de confirmación con carta de perfil (se envía una sola vez; best
  // effort: si tiene los DMs cerrados (50007) queda marcado como notificado).
  void sendLinkConfirmationDm(context, interaction.user.id, interaction.user.id);
}

/**
 * Flujo administrativo: vincula la Riot ID indicada al miembro objetivo.
 * Reutiliza el flujo completo de validación (`accounts.linkAccount`: Riot ID →
 * PUID vía Account-V1, comprobación de que el PUID no pertenezca a otro
 * usuario de Discord e inserción/actualización en `linked_users` para el
 * `discord_id` objetivo) y le asigna de inmediato el rol de verificado y los
 * roles automáticos de rango/main.
 */
async function linkForAnotherMember(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
  riotId: string,
  targetUser: User,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'La vinculación a otro miembro solo puede hacerse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // El objetivo debe ser miembro del servidor: caché primero y, si no está,
  // un fetch puntual de ese único userId (nunca un fetch masivo).
  const targetMember =
    guild.members.cache.get(targetUser.id) ??
    (await guild.members.fetch(targetUser.id).catch(() => null));
  if (!targetMember) {
    await interaction.reply({
      content: `❌ <@${targetUser.id}> no está en el servidor; no se le puede vincular una cuenta de Riot.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // Valida con Riot y guarda el vínculo para el discord_id objetivo. Si el
  // PUID ya pertenece a otro miembro, `linkAccount` lanza
  // `AccountAlreadyLinkedError` con el dueño actual y el manejador global lo
  // responde con el mensaje (incluye la mención al usuario que lo tiene).
  const result = await context.accounts.linkAccount(
    targetUser.id,
    riotId,
    interaction.user.id,
  );

  // Roles automáticos de rango/main del objetivo (fire-and-forget, no bloquea).
  syncUserRolesAsync(context, targetUser.id, 'vinculación administrativa vía /vincular');

  let roleNote = '';
  const roleId = context.config.verifiedRoleId;
  if (roleId) {
    const assigned = await ensureVerifiedRole(
      targetMember,
      roleId,
      'Cuenta de Riot vinculada por un administrador vía /vincular',
    );
    if (!assigned) {
      roleNote = `⚠️ La cuenta quedó vinculada, pero no pude asignar el rol de verificado a <@${targetUser.id}> (revisa el permiso "Gestionar roles" y que el rol esté por debajo del rol más alto del bot).`;
    }
  }

  const embed = await buildLinkEmbed(result, context.ddragon);
  const riotIdText = `${escapeMarkdown(result.user.gameName)}#${escapeMarkdown(result.user.tagLine)}`;
  await interaction.editReply({
    embeds: [embed],
    content: [
      `🔧 Vinculación administrativa: se vinculó la cuenta **${riotIdText}** a <@${targetUser.id}>.`,
      roleNote,
    ]
      .filter(Boolean)
      .join('\n'),
  });

  logger.info('Vinculación administrativa completada', {
    adminId: interaction.user.id,
    targetUserId: targetUser.id,
    riotId: `${result.user.gameName}#${result.user.tagLine}`,
  });

  // DM de confirmación con carta de perfil y atribución al administrador
  // (se envía una sola vez; best effort: los fallos quedan en WARN).
  void sendLinkConfirmationDm(context, targetUser.id, interaction.user.id);
}

export const command: SlashCommand = { data, execute };
