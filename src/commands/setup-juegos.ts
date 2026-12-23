import {
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Guild,
  type TextChannel,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import {
  GAME_ROLES_CHANNEL_ID,
  ensureGameHubSetup,
  publishGameRolesPanel,
  type GameHubSetupResult,
} from '../services/gameHubSetupService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { pluralize } from '../utils/format.js';

/**
 * `/setup-juegos` (Admin / ManageGuild): setup idempotente del hub multijuego
 * (Roblox · TFT · Dofus Retro · Valorant):
 *
 * 1. Crea o verifica los 4 roles de juego y audita la jerarquía/permisos de
 *    LOLSITO (ManageRoles + ManageChannels + MoveMembers, rol por encima de
 *    los 4 roles de juego).
 * 2. Crea o verifica las 4 categorías y sus canales (chat, LFG, voz
 *    CREAR PERSONALIZADO y voz GENERAL) con permisos bloqueados para
 *    `@everyone` y abiertos para el rol del juego + el bot.
 * 3. Publica (o actualiza) el panel `LIGOLEYEN · Juegos de la Comunidad` con
 *    el selector multi-rol en el canal de roles fijo.
 * 4. Responde al admin con un resumen: roles, permisos auditados y canales.
 *
 * Nunca toca los canales fijos de LoL existentes.
 */
export const data = new SlashCommandBuilder()
  .setName('setup-juegos')
  .setDescription(
    '(Admin) Crea/verifica roles, categorías, canales y panel multijuego (Roblox, TFT, Dofus Retro, Valorant)',
  )
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'Usa el comando dentro del servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const permissions = interaction.memberPermissions;
  const isAdmin = permissions?.has(PermissionFlagsBits.Administrator) ?? false;
  const canManageGuild = permissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
  if (!isAdmin && !canManageGuild) {
    await interaction.reply({
      content: '⛔ Este comando es exclusivo de administradores (o requiere *Gestionar el servidor*).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // 1) Roles + auditoría + categorías + canales (idempotente, nunca lanza).
  const result = await ensureGameHubSetup(guild);

  // 2) Panel multijuego en el canal de roles fijo (publicar o actualizar).
  const panelLine = await publishPanelLine(context, guild);

  // 3) Resumen para el admin.
  await interaction.editReply({ embeds: [buildSummaryEmbed(result, panelLine)] });
}

/** Publica o actualiza el panel y devuelve la línea de estado para el resumen. */
async function publishPanelLine(
  context: BotContext,
  guild: Guild,
): Promise<string> {
  const channel = await guild.channels.fetch(GAME_ROLES_CHANNEL_ID).catch(() => null);
  if (!channel || channel.type !== ChannelType.GuildText) {
    logger.warn('No se encontró el canal de roles fijo para el panel multijuego', {
      guildId: guild.id,
      channelId: GAME_ROLES_CHANNEL_ID,
    });
    return `⚠️ No encontré el canal de roles \`${GAME_ROLES_CHANNEL_ID}\`; el panel no se publicó.`;
  }
  const botUserId = context.client.user?.id;
  if (!botUserId) {
    return '⚠️ No pude resolver mi usuario; el panel no se publicó.';
  }
  try {
    const action = await publishGameRolesPanel(channel as TextChannel, botUserId);
    const verb = action === 'updated' ? 'actualizado' : 'publicado';
    return `📋 Panel **LIGOLEYEN · Juegos de la Comunidad** ${verb} en <#${channel.id}>.`;
  } catch (error) {
    logger.warn('No se pudo publicar el panel multijuego', {
      guildId: guild.id,
      channelId: GAME_ROLES_CHANNEL_ID,
      error,
    });
    return '⚠️ No pude publicar el panel multijuego (revisa mis permisos en el canal de roles).';
  }
}

/** Embed de resumen para el admin: roles, permisos auditados y canales. */
function buildSummaryEmbed(result: GameHubSetupResult, panelLine: string): EmbedBuilder {
  const roleLines = [
    ...result.rolesCreated.map((name) => `🆕 **${name}** (creado)`),
    ...result.rolesReused.map((name) => `♻️ **${name}** (verificado)`),
  ];
  const categoryLines = [
    ...result.categoriesCreated.map((name) => `🆕 ${name}`),
    ...result.categoriesSynced.map((name) => `♻️ ${name}`),
  ];
  const channelLines = [
    ...result.channelsCreated.map((name) => `🆕 ${name}`),
    ...result.channelsSynced.map((name) => `♻️ ${name}`),
  ];

  const auditOk = result.permissionWarnings.length === 0;
  const embed = new EmbedBuilder()
    .setColor(auditOk ? COLORS.win : COLORS.tilt)
    .setTitle('🎮 Setup multijuego completado')
    .setDescription(
      [
        'Hub de la comunidad: **Roblox · TFT · Dofus Retro · Valorant**.',
        '',
        auditOk
          ? '✅ Jerarquía y permisos de LOLSITO auditados sin incidencias.'
          : '⚠️ Hub avisos de jerarquía/permisos; revisa el campo **Avisos**.',
        panelLine,
      ].join('\n'),
    )
    .addFields(
      {
        name: `🎭 Roles (${result.rolesCreated.length + result.rolesReused.length})`,
        value: roleLines.length > 0 ? roleLines.join('\n') : '_Sin cambios._',
        inline: false,
      },
      {
        name: `🗂️ Categorías (${result.categoriesCreated.length + result.categoriesSynced.length})`,
        value: categoryLines.length > 0 ? categoryLines.join('\n') : '_Sin cambios._',
        inline: false,
      },
      {
        name: `📺 Canales (${result.channelsCreated.length + result.channelsSynced.length} ${pluralize(result.channelsCreated.length + result.channelsSynced.length, 'listo', 'listos')})`,
        value:
          channelLines.length > 0
            ? channelLines.slice(0, 24).join('\n') +
              (channelLines.length > 24 ? `\n_…y ${channelLines.length - 24} más._` : '')
            : '_Sin cambios._',
        inline: false,
      },
    )
    .setFooter({ text: 'LOLSITO · setup multijuego idempotente' })
    .setTimestamp(new Date());

  if (result.permissionWarnings.length > 0) {
    embed.addFields({
      name: '⚠️ Avisos',
      value: result.permissionWarnings.join('\n').slice(0, 1024),
      inline: false,
    });
  }
  return embed;
}

export const command: SlashCommand = { data, execute };