import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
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
import { LINE_ROLE_DEFS, syncUserRoles } from '../services/roleSyncService.js';
import {
  ensureValorantCommunity,
  type ValorantCommunityResult,
} from '../services/valorantCommunityService.js';
import type { BotContext } from '../types/bot.js';
import type { SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { pluralize } from '../utils/format.js';
import { escapeMarkdown } from '../utils/text.js';

/** Pausa entre miembros para no saturar Discord ni los rate limits de Riot. */
const SYNC_PAUSE_MS = 1000;

/**
 * `/setup` (solo administradores): comando consolidado para configuraciones
 * del servidor con subcomandos:
 *
 * - `juegos`: configura roles, canales y el selector de juegos (Roblox, TFT, Dofus Retro)
 * - `roles-lol`: publica el panel de roles para elegir tu línea main
 * - `sync-roles`: sincroniza roles automáticos de rango y main de todos los vinculados
 * - `valorant`: provisiona la subcomunidad abierta `🎯 · VALORANT` (canales
 *   con prefijos visuales + foro `cronicas-valorant` espejo de
 *   `cronicas-grieta`) y guarda sus IDs en `bot_channels`
 * - `todo`: ejecuta `juegos` + `valorant` en una sola pasada
 */
export const data = new SlashCommandBuilder()
  .setName('setup')
  .setDescription('Configuraciones administrativas del servidor (juegos, roles, sincronización)')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addSubcommand((subcommand) =>
    subcommand
      .setName('juegos')
      .setDescription('Configura roles, canales y el selector de juegos (Roblox, TFT, Dofus)'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('valorant')
      .setDescription('Provisiona la subcomunidad abierta 🎯 · VALORANT (canales y foro)'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('todo')
      .setDescription('Ejecuta juegos y subcomunidad VALORANT en una sola pasada'),
  )
  .addSubcommand((subcommand) =>
    subcommand.setName('roles-lol').setDescription('Publica el panel de roles para elegir tu línea main'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('sync-roles')
      .setDescription('Sincroniza los roles automáticos de rango y main de todos los vinculados'),
  );

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }

  const subcommand = interaction.options.getSubcommand();

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (subcommand === 'juegos') {
    await handleJuegos(interaction, context, guild);
  } else if (subcommand === 'valorant') {
    await handleValorant(interaction, context, guild);
  } else if (subcommand === 'todo') {
    await handleTodo(interaction, context, guild);
  } else if (subcommand === 'roles-lol') {
    await handleRolesLol(interaction, context, guild);
  } else if (subcommand === 'sync-roles') {
    await handleSyncRoles(interaction, context);
  }
}

async function handleJuegos(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
  guild: Guild,
): Promise<void> {
  // 1) Roles + auditoría + categorías + canales (idempotente, nunca lanza).
  const result = await ensureGameHubSetup(guild);

  // 2) Panel multijuego en el canal de roles fijo (publicar o actualizar).
  const panelLine = await publishPanelLine(context, guild);

  // 3) Resumen para el admin.
  await interaction.editReply({ embeds: [buildSummaryEmbed(result, panelLine)] });
}

/**
 * `/setup valorant`: aprovisiona la subcomunidad abierta `🎯 · VALORANT`
 * (idempotente, nunca lanza) y guarda los IDs de `reportes-valorant`,
 * `cronicas-valorant` y `scouting-valorant` en `bot_channels`.
 */
async function handleValorant(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
  guild: Guild,
): Promise<void> {
  const result = await ensureValorantCommunity(guild, context.database);
  await interaction.editReply({ embeds: [buildValorantSummaryEmbed(result)] });
}

/**
 * `/setup todo`: una sola pasada con el hub de juegos + la subcomunidad
 * VALORANT (ambos idempotentes); el resumen combina ambas secciones.
 */
async function handleTodo(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
  guild: Guild,
): Promise<void> {
  const gameResult = await ensureGameHubSetup(guild);
  const panelLine = await publishPanelLine(context, guild);
  const valorantResult = await ensureValorantCommunity(guild, context.database);

  const embed = buildSummaryEmbed(gameResult, panelLine);
  embed.addFields(...buildValorantFields(valorantResult));
  await interaction.editReply({ embeds: [embed] });
}

/** Campos del embed con el resumen de la subcomunidad VALORANT. */
function buildValorantFields(result: ValorantCommunityResult) {
  const categoryLine = result.categoryCreated
    ? '🆕 Categoría creada y abierta (`ViewChannel: true` para @everyone).'
    : result.categorySynced
      ? '♻️ Categoría existente abierta y permisos sincronizados.'
      : '_Sin cambios en la categoría._';
  const channelLines = [
    ...result.channelsCreated.map((name) => `🆕 ${name}`),
    ...result.channelsSynced.map((name) => `♻️ ${name}`),
  ];
  return [
    {
      name: '🎯 Subcomunidad 🎯 · VALORANT (abierta)',
      value: categoryLine,
      inline: false,
    },
    {
      name: `📺 Canales VALORANT (${result.channelsCreated.length + result.channelsSynced.length} ${pluralize(result.channelsCreated.length + result.channelsSynced.length, 'listo', 'listos')})`,
      value:
        channelLines.length > 0
          ? channelLines.slice(0, 20).join('\n') +
            (channelLines.length > 20 ? `\n_…y ${channelLines.length - 20} más._` : '')
          : '_Sin cambios._',
      inline: false,
    },
    {
      name: '💾 bot_channels',
      value:
        result.registered.length > 0
          ? result.registered.join('\n')
          : '_Nada nuevo registrado (entradas vigentes conservadas)._',
      inline: false,
    },
    ...(result.warnings.length > 0
      ? [
          {
            name: '⚠️ Avisos VALORANT',
            value: result.warnings.join('\n').slice(0, 1024),
            inline: false,
          },
        ]
      : []),
  ] satisfies Array<{ name: string; value: string; inline: boolean }>;
}

/** Embed resumen de `/setup valorant`. */
function buildValorantSummaryEmbed(result: ValorantCommunityResult): EmbedBuilder {
  const auditOk = result.warnings.length === 0;
  const embed = new EmbedBuilder()
    .setColor(auditOk ? COLORS.win : COLORS.tilt)
    .setTitle('🎯 Subcomunidad VALORANT aprovisionada')
    .setDescription(
      [
        'Subcomunidad **abierta** `🎯 · VALORANT` (estilo `💗 · LIGOLEYEN`):',
        '@everyone puede ver (y chatear en los canales abiertos) sin bloqueos privados.',
        '',
        'El poller y los reportes de VALORANT publicarán en `reportes-valorant` y',
        'las tarjetas del foro en `cronicas-valorant` (espejo de `cronicas-grieta`),',
        '**siempre sin menciones** (`allowedMentions: { parse: [] }`).',
        '`1557880079407906909` queda solo como fallback hasta el primer `/setup valorant`.',
      ].join('\n'),
    )
    .addFields(...buildValorantFields(result))
    .setFooter({ text: 'LOLSITO · setup de subcomunidad VALORANT idempotente' })
    .setTimestamp(new Date());
  return embed;
}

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

async function handleRolesLol(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
  guild: Guild,
): Promise<void> {
  const rolesChannel = await findRolesChannel(guild);
  if (!rolesChannel) {
    await interaction.editReply({
      content: '❌ No encontré un canal de texto llamado `#roles`. Créalo o renombra uno e inténtalo de nuevo.',
    });
    return;
  }

  await rolesChannel.send({
    embeds: [buildPanelEmbed()],
    components: buildPanelButtons(),
  });

  await interaction.editReply({
    content: `✅ Panel de roles publicado en ${rolesChannel}.`,
  });
}

function buildPanelEmbed(): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('🎮 Elige tu línea main')
    .setDescription(
      [
        'Pulsa el botón de tu línea para obtener su rol (`Main Top`, `Main Jungla`, …).',
        '',
        'Estos roles se sincronizan automáticamente con tu rango y maestría vía `/setup sync-roles`,',
        'pero puedes elegir tu línea manualmente cuando quieras.',
      ].join('\n'),
    )
    .setTimestamp(new Date());
}

function buildPanelButtons(): ActionRowBuilder<ButtonBuilder>[] {
  const row = new ActionRowBuilder<ButtonBuilder>();
  for (const def of LINE_ROLE_DEFS) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`panel_role:${def.key}`)
        .setLabel(def.name.replace('Main ', ''))
        .setStyle(ButtonStyle.Primary),
    );
  }
  return [row];
}

async function findRolesChannel(guild: Guild): Promise<TextChannel | null> {
  const channels = (await guild.channels.fetch().catch(() => null)) ?? guild.channels.cache;
  const textChannels = [...channels.values()].filter(
    (channel): channel is TextChannel =>
      channel !== null && channel.type === ChannelType.GuildText,
  );
  return (
    textChannels.find((channel) => channel.name.toLowerCase() === 'roles') ??
    textChannels.find((channel) => channel.name.toLowerCase().includes('roles')) ??
    null
  );
}

async function handleSyncRoles(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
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
      failed.push(`<@${user.discordId}> · ${escapeMarkdown(outcome.note ?? 'error desconocido'.slice(0, 80))}`);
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

export const command: SlashCommand = { data, execute };
