import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type CategoryChannel,
  type Guild,
  type GuildBasedChannel,
  GuildMember,
  type MessageActionRowComponentBuilder,
  type OverwriteData,
  type Role,
  type StringSelectMenuInteraction,
  type TextChannel,
  type VoiceChannel,
  type VoiceState,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext } from '../types/bot.js';
import type { GameVoiceRoom } from '../types/app.js';
import { getDiscordErrorCode } from './discordEventService.js';
import {
  VALORANT_CATEGORY_NAMES,
  VALORANT_VOICE_TRIGGER_NAME,
} from './valorantCommunityService.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/**
 * Hub multijuego de la comunidad (Roblox · TFT · Dofus Retro):
 *
 * 1. Roles idempotentes por nombre exacto (sin `hoist`, `mentionable: true`).
 * 2. Auditoría de jerarquía: el rol más alto de LOLSITO debe estar por encima
 *    de los 3 roles de juego y tener ManageRoles + ManageChannels +
 *    MoveMembers; si falta algo, el resultado lleva avisos claros.
 * 3. Categorías + canales (chat de comunidad, LFG, voz Join-to-Create y voz
 *    general fija) con `permissionOverwrites` bloqueados para `@everyone` y
 *    abiertos solo para el rol del juego + el bot. Los canales existentes se
 *    reutilizan/buscan por nombre y se sincronizan con `lockPermissions()`.
 * 4. Salas de voz temporales Join-to-Create: al entrar a
 *    `╠-🔊・CREAR PERSONALIZADO` se crea `🔊 Sala de <displayName>` privada en
 *    la misma categoría (visible para todos, Connect denegado), se publica un
 *    anuncio `🔊 Sala privada de <usuario>` con botón «Pedir permiso» en el
 *    chat-* de la categoría y, al vaciarse, se elimina automáticamente tras
 *    30 segundos (temporizador cancelable + barrido de respaldo). Los IDs
 *    activos viven en un Map en memoria sincronizado con Neon
 *    (`game_voice_rooms`) para sobrevivir a reinicios SIN borrar nunca canales
 *    fijos (solo se borran canales registrados).
 * 5. Panel `LIGOLEYEN · Juegos de la Comunidad` con select
 *    `game_roles_select` en el canal de roles fijo `1557863298567766036`.
 *
 * VALORANT ya NO vive en este hub privado: es una subcomunidad ABIERTA
 * (`🎯 · VALORANT`, `ViewChannel: true` para `@everyone`) provisionada por
 * `valorantCommunityService.ensureValorantCommunity` (`/setup valorant`). Sus
 * canales siguen usando el disparador Join-to-Create (este servicio acepta
 * ambos formatos de nombre) y sus salas temporales se limpian igual.
 *
 * NUNCA se tocan los canales fijos de LoL (categoría de voz LoL,
 * 1557863302510411829, 1557891661445603428, #chat-ligoleyen, hub de eventos,
 * cronicas-grieta): este servicio solo crea/busca sus propios canales por
 * nombre dentro de sus 3 categorías.
 */

/** Canal fijo de roles donde vive el panel multijuego (no se renombra ni se toca su estructura). */
export const GAME_ROLES_CHANNEL_ID = '1557863298567766036';

/** CustomId del selector multi-juego del panel. */
export const GAME_ROLES_SELECT_CUSTOM_ID = 'game_roles_select';

/** Título del embed del panel (se usa para encontrarlo y editarlo, no duplicarlo). */
export const GAME_ROLES_PANEL_TITLE = 'LIGOLEYEN · Juegos de la Comunidad';

/**
 * Nombre del canal disparador Join-to-Create del hub (idéntico en las 3
 * categorías de juegos; el de VALORANT usa el formato `╠─🔊・`, ver abajo).
 */
export const CUSTOM_VOICE_TRIGGER_NAME = '╠-🔊・CREAR PERSONALIZADO';

/**
 * Nombres aceptados del disparador Join-to-Create: el formato histórico del
 * hub (`╠-🔊・`) + el de la subcomunidad abierta VALORANT (`╠─🔊・`). Ambos
 * disparan la creación de salas temporales.
 */
const CUSTOM_VOICE_TRIGGER_NAMES: readonly string[] = [
  CUSTOM_VOICE_TRIGGER_NAME,
  VALORANT_VOICE_TRIGGER_NAME,
];

/** Intervalo del barrido de respaldo de salas temporales (30 s, como los lobbies). */
const GAME_VOICE_SWEEP_MS = 30_000;

/** Definición estática de cada juego del hub. */
export interface GameHubGame {
  /** Clave interna = valor del select (`game_roles_select`). */
  key: string;
  /** Nombre exacto del rol (crear/reutilizar por este nombre). */
  roleName: string;
  roleColor: number;
  selectEmoji: string;
  selectDescription: string;
  categoryName: string;
  chatChannelName: string;
  lfgChannelName: string;
  customVoiceChannelName: string;
  generalVoiceChannelName: string;
}

/**
 * Los 3 juegos del hub privado (el hub de LoL existente no se toca). Valorant
 * se gestiona aparte como subcomunidad abierta (`valorantCommunityService`).
 */
export const GAME_HUB_GAMES: readonly GameHubGame[] = [
  {
    key: 'roblox',
    roleName: 'Roblox',
    roleColor: 0xe2231a,
    selectEmoji: '🎮',
    selectDescription: 'Rol, chat, buscar grupo y voz dedicada de Roblox',
    categoryName: '🎮 • ROBLOX',
    chatChannelName: '╠-💬chat-roblox',
    lfgChannelName: '╠-🔎buscar-grupo-roblox',
    customVoiceChannelName: CUSTOM_VOICE_TRIGGER_NAME,
    generalVoiceChannelName: '╚-🔊・GENERAL ROBLOX',
  },
  {
    key: 'tft',
    roleName: 'TFT',
    roleColor: 0x0bc6e3,
    selectEmoji: '♟️',
    selectDescription: 'Rol, chat, buscar grupo y voz dedicada de TFT',
    categoryName: '♟️ • TFT',
    chatChannelName: '╠-💬chat-tft',
    lfgChannelName: '╠-🔎buscar-grupo-tft',
    customVoiceChannelName: CUSTOM_VOICE_TRIGGER_NAME,
    generalVoiceChannelName: '╚-🔊・GENERAL TFT',
  },
  {
    key: 'dofus',
    roleName: 'Dofus Retro',
    roleColor: 0xe67e22,
    selectEmoji: '🐉',
    selectDescription: 'Rol, chat, buscar grupo y voz dedicada de Dofus Retro',
    categoryName: '🐉 • DOFUS RETRO',
    chatChannelName: '╠-💬chat-dofus-retro',
    lfgChannelName: '╠-🔎buscar-grupo-dofus',
    customVoiceChannelName: CUSTOM_VOICE_TRIGGER_NAME,
    generalVoiceChannelName: '╚-🔊・GENERAL DOFUS',
  },
] as const satisfies readonly GameHubGame[];

/** Resultado de `ensureGameHubSetup` para el resumen del comando `/setup-juegos`. */
export interface GameHubSetupResult {
  rolesCreated: string[];
  rolesReused: string[];
  categoriesCreated: string[];
  categoriesSynced: string[];
  channelsCreated: string[];
  channelsSynced: string[];
  /** Avisos de jerarquía/permisos o fallos parciales (canal del comando). */
  permissionWarnings: string[];
}

/** Canales que este servicio sabe gestionar (categoría, texto y voz). */
type ManagedChannel = CategoryChannel | TextChannel | VoiceChannel;

/**
 * Normaliza un nombre de canal para comparar (minúsculas y espacios → guiones),
 * de modo que la búsqueda idempotente funcione aunque Discord normalice el
 * nombre guardado.
 */
function normalizeChannelName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '-');
}

/** Busca un canal gestionable por nombre normalizado + tipo + padre exacto. */
function findManagedChannel(
  allChannels: readonly (GuildBasedChannel | null)[],
  name: string,
  type: ChannelType.GuildCategory | ChannelType.GuildText | ChannelType.GuildVoice,
  parentId: string | null,
): ManagedChannel | undefined {
  const target = normalizeChannelName(name);
  const match = allChannels.find(
    (channel) =>
      channel !== null &&
      channel.type === type &&
      channel.parentId === parentId &&
      normalizeChannelName(channel.name) === target,
  );
  return match as ManagedChannel | undefined;
}

/**
 * Overwrites estándar del hub: `@everyone` sin Ver (canal privado), el rol del
 * juego con acceso completo de texto + voz y LOLSITO con gestión total.
 */
function buildGameOverwrites(
  guild: Guild,
  gameRole: Role,
  botId: string,
): OverwriteData[] {
  return [
    {
      id: guild.roles.everyone.id,
      allow: [],
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: gameRole.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.AddReactions,
        PermissionFlagsBits.Connect,
        PermissionFlagsBits.Speak,
        PermissionFlagsBits.Stream,
        PermissionFlagsBits.UseVAD,
      ],
      deny: [],
    },
    {
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.MoveMembers,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
      ],
      deny: [],
    },
  ];
}

/**
 * Sincroniza los `permissionOverwrites` de un canal existente (categoría o
 * canal hijo) con el set estándar del hub. Se usa en cada pasada de setup para
 * que canales ya creados queden bloqueados/abiertos igual que los nuevos.
 */
export async function lockPermissions(
  channel: ManagedChannel,
  overwrites: readonly OverwriteData[],
): Promise<void> {
  await channel.edit({ permissionOverwrites: [...overwrites] });
}

/** Crea o reutiliza (por nombre exacto) el rol de un juego; sin `hoist`. */
async function ensureGameRole(
  guild: Guild,
  game: GameHubGame,
  allRoles: readonly Role[],
): Promise<{ role: Role; created: boolean } | null> {
  const existing = allRoles.find((role) => role.name === game.roleName);
  if (existing) return { role: existing, created: false };
  try {
    const role = await guild.roles.create({
      name: game.roleName,
      color: game.roleColor,
      hoist: false,
      mentionable: true,
      permissions: [],
      reason: 'Setup multijuego LIGOLEYEN (/setup-juegos)',
    });
    return { role, created: true };
  } catch (error) {
    logger.warn('No se pudo crear el rol de juego', { role: game.roleName, error });
    // Reintentar una vez por carrera (p. ej. dos setups simultáneos).
    const refetched = await guild.roles.fetch().catch(() => null);
    const raced = refetched?.find((role) => role.name === game.roleName);
    if (raced) return { role: raced, created: false };
    return null;
  }
}

/**
 * Auditoría de jerarquía/permisos de LOLSITO: el rol más alto del bot debe
 * estar por encima de los 4 roles de juego y tener ManageRoles,
 * ManageChannels y MoveMembers. Cada incumplimiento produce un aviso claro.
 */
function auditBotHierarchy(guild: Guild, gameRoles: readonly Role[]): string[] {
  const warnings: string[] = [];
  const me = guild.members.me;
  if (!me) {
    warnings.push(
      '⚠️ No pude leer mi miembro en el servidor (LOLSITO); no audité la jerarquía de roles.',
    );
    return warnings;
  }

  const topRole = me.roles.highest;
  for (const role of gameRoles) {
    if (topRole.rawPosition <= role.rawPosition) {
      warnings.push(
        `⚠️ Jerarquía: el rol más alto de LOLSITO (**${topRole.name}**) debe estar por encima de **${role.name}**.`,
      );
    }
  }

  const requiredFlags = [
    [PermissionFlagsBits.ManageRoles, 'Gestionar roles (ManageRoles)'],
    [PermissionFlagsBits.ManageChannels, 'Gestionar canales (ManageChannels)'],
    [PermissionFlagsBits.MoveMembers, 'Mover miembros (MoveMembers)'],
  ] as const;
  for (const [flag, label] of requiredFlags) {
    if (!me.permissions.has(flag)) {
      warnings.push(
        `⚠️ Permisos: a LOLSITO le falta **${label}** en su rol más alto (**${topRole.name}**).`,
      );
    }
  }
  return warnings;
}

/** Crea o sincroniza la categoría de un juego (permisos bloqueados/abiertos). */
async function ensureGameCategory(
  guild: Guild,
  game: GameHubGame,
  overwrites: readonly OverwriteData[],
  allChannels: readonly (GuildBasedChannel | null)[],
  result: GameHubSetupResult,
): Promise<CategoryChannel | null> {
  const existing = findManagedChannel(
    allChannels,
    game.categoryName,
    ChannelType.GuildCategory,
    null,
  ) as CategoryChannel | undefined;
  if (existing) {
    try {
      await lockPermissions(existing, overwrites);
      result.categoriesSynced.push(game.categoryName);
    } catch (error) {
      logger.warn('No se pudo sincronizar la categoría de juego', {
        category: game.categoryName,
        error,
      });
      result.permissionWarnings.push(
        `⚠️ No pude sincronizar los permisos de la categoría ${game.categoryName}.`,
      );
    }
    return existing;
  }
  try {
    const created = await guild.channels.create({
      name: game.categoryName,
      type: ChannelType.GuildCategory,
      permissionOverwrites: [...overwrites],
    });
    result.categoriesCreated.push(game.categoryName);
    return created;
  } catch (error) {
    logger.warn('No se pudo crear la categoría de juego', { category: game.categoryName, error });
    result.permissionWarnings.push(
      `⚠️ No pude crear la categoría **${game.categoryName}** (revisa *Gestionar canales*).`,
    );
    return null;
  }
}

/** Especificación de un canal hijo (nombre exacto + tipo). */
interface GameChannelSpec {
  name: string;
  type: ChannelType.GuildText | ChannelType.GuildVoice;
}

/** Crea o verifica (y sincroniza con `lockPermissions`) un canal hijo del hub. */
async function ensureGameChannel(
  guild: Guild,
  spec: GameChannelSpec,
  parent: CategoryChannel,
  overwrites: readonly OverwriteData[],
  allChannels: readonly (GuildBasedChannel | null)[],
  result: GameHubSetupResult,
): Promise<void> {
  const existing = findManagedChannel(allChannels, spec.name, spec.type, parent.id) as
    | TextChannel
    | VoiceChannel
    | undefined;
  if (existing) {
    try {
      if (existing.parentId !== parent.id) {
        await existing.setParent(parent.id);
      }
      await lockPermissions(existing, overwrites);
      result.channelsSynced.push(spec.name);
    } catch (error) {
      logger.warn('No se pudo sincronizar un canal de juego', { channel: spec.name, error });
      result.permissionWarnings.push(`⚠️ No pude sincronizar el canal **${spec.name}**.`);
    }
    return;
  }
  try {
    await guild.channels.create({
      name: spec.name,
      type: spec.type,
      parent: parent.id,
      permissionOverwrites: [...overwrites],
    });
    result.channelsCreated.push(spec.name);
  } catch (error) {
    logger.warn('No se pudo crear un canal de juego', { channel: spec.name, error });
    result.permissionWarnings.push(
      `⚠️ No pude crear el canal **${spec.name}** (revisa *Gestionar canales*).`,
    );
  }
}

/**
 * Setup idempotente del hub multijuego: roles → auditoría → categorías →
 * canales (chat, LFG, voz CREAR PERSONALIZADO y voz GENERAL) de los 4 juegos.
 * Nunca lanza: cada fallo parcial queda como aviso en el resultado. No toca
 * los canales fijos de LoL.
 */
export async function ensureGameHubSetup(guild: Guild): Promise<GameHubSetupResult> {
  const result: GameHubSetupResult = {
    rolesCreated: [],
    rolesReused: [],
    categoriesCreated: [],
    categoriesSynced: [],
    channelsCreated: [],
    channelsSynced: [],
    permissionWarnings: [],
  };

  // 1) Roles: una pasada de fetch si la caché está vacía o falta alguno.
  let allRoles = [...guild.roles.cache.values()];
  const missingAny = GAME_HUB_GAMES.some(
    (game) => !allRoles.some((role) => role.name === game.roleName),
  );
  if (allRoles.length === 0 || missingAny) {
    const fetched = await guild.roles.fetch().catch(() => null);
    if (fetched) allRoles = [...fetched.values()];
  }

  const rolesByKey = new Map<string, Role>();
  for (const game of GAME_HUB_GAMES) {
    const ensured = await ensureGameRole(guild, game, allRoles);
    if (!ensured) {
      result.permissionWarnings.push(
        `⚠️ No pude crear/reutilizar el rol **${game.roleName}** (revisa *Gestionar roles* y la jerarquía).`,
      );
      continue;
    }
    rolesByKey.set(game.key, ensured.role);
    if (ensured.created) result.rolesCreated.push(game.roleName);
    else result.rolesReused.push(game.roleName);
  }

  // 2) Auditoría de jerarquía/permisos de LOLSITO sobre los 4 roles.
  result.permissionWarnings.push(...auditBotHierarchy(guild, [...rolesByKey.values()]));

  // 3) Canales: una sola pasada REST si la caché está vacía.
  let allChannels: (GuildBasedChannel | null)[] = [...guild.channels.cache.values()];
  if (allChannels.length === 0) {
    const fetched = await guild.channels.fetch().catch(() => null);
    if (fetched) allChannels = [...fetched.values()];
  }

  const me = guild.members.me;
  const botId = me?.id ?? null;

  for (const game of GAME_HUB_GAMES) {
    const gameRole = rolesByKey.get(game.key);
    if (!gameRole || !botId) {
      continue; // Ya hay un aviso explícito arriba (rol o bot no resolvidos).
    }
    const overwrites = buildGameOverwrites(guild, gameRole, botId);
    const category = await ensureGameCategory(guild, game, overwrites, allChannels, result);
    if (!category) continue;

    const specs: readonly GameChannelSpec[] = [
      { name: game.chatChannelName, type: ChannelType.GuildText },
      { name: game.lfgChannelName, type: ChannelType.GuildText },
      { name: game.customVoiceChannelName, type: ChannelType.GuildVoice },
      { name: game.generalVoiceChannelName, type: ChannelType.GuildVoice },
    ];
    for (const spec of specs) {
      await ensureGameChannel(guild, spec, category, overwrites, allChannels, result);
    }
  }

  return result;
}

// ── Panel multijuego (canal de roles fijo 1557863298567766036) ──────────────

/** Embed + select `game_roles_select` del panel LIGOLEYEN · Juegos de la Comunidad. */
export function buildGameRolesPanel(): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(GAME_ROLES_PANEL_TITLE)
    .setDescription(
      [
        'Elige con el menú de abajo los juegos a los que perteneces (hasta 4).',
        '',
        ...GAME_HUB_GAMES.map(
          (game) =>
            `${game.selectEmoji} **${game.roleName}** — desbloquea ${game.chatChannelName}, ${game.lfgChannelName}, la voz ${game.generalVoiceChannelName} y tu sala **CREAR PERSONALIZADO** propia.`,
        ),
        '',
        'Los roles se sincronizan al instante: lo que desmarques se te quitará.',
      ].join('\n'),
    )
    .setFooter({ text: 'LOLSITO · selector multijuego de la comunidad' })
    .setTimestamp(new Date());

  const menu = new StringSelectMenuBuilder()
    .setCustomId(GAME_ROLES_SELECT_CUSTOM_ID)
    .setPlaceholder('Elige tus juegos…')
    .setMinValues(0)
    .setMaxValues(GAME_HUB_GAMES.length);
  for (const game of GAME_HUB_GAMES) {
    menu.addOptions({
      label: game.roleName,
      value: game.key,
      description: truncate(game.selectDescription, 100),
      emoji: game.selectEmoji,
    });
  }

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(menu),
  ];
  return { embeds: [embed], components };
}

/**
 * Publica o actualiza (si ya existe un mensaje previo del bot con el select
 * `game_roles_select`) el panel multijuego en el canal de roles fijo.
 */
export async function publishGameRolesPanel(
  channel: TextChannel,
  botUserId: string,
): Promise<'published' | 'updated'> {
  const panel = buildGameRolesPanel();

  // Buscar un mensaje previo del bot que contenga el select (idempotencia).
  const messages = await channel.messages.fetch({ limit: 25 }).catch(() => null);
  if (messages) {
    for (const message of messages.values()) {
      if (message.author.id !== botUserId) continue;
      const hasSelect = message.components.some(
        (row) =>
          (row as { components?: readonly { customId?: string }[] }).components?.some(
            (component) => component.customId === GAME_ROLES_SELECT_CUSTOM_ID,
          ) ?? false,
      );
      if (!hasSelect) continue;
      try {
        await message.edit({ embeds: panel.embeds, components: panel.components });
        return 'updated';
      } catch (error) {
        logger.warn('No se pudo actualizar el panel multijuego existente', {
          channelId: channel.id,
          messageId: message.id,
          error,
        });
        break;
      }
    }
  }

  await channel.send({ embeds: panel.embeds, components: panel.components });
  return 'published';
}

/**
 * Handler del select `game_roles_select`: sincroniza los 4 roles del juego
 * según la selección (agrega los elegidos y remueve los no elegidos) y
 * responde en efímero con los juegos activos y sus canales desbloqueados.
 */
export async function handleGameRolesSelect(
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  const member = interaction.member;
  if (!(member instanceof GuildMember)) {
    await interaction.reply({
      content: 'Usa el selector dentro del servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const guild = member.guild;
  const selected = new Set(interaction.values);
  const activeLines: string[] = [];
  const warnings: string[] = [];

  for (const game of GAME_HUB_GAMES) {
    const role = guild.roles.cache.find((candidate) => candidate.name === game.roleName);
    if (!role) {
      warnings.push(
        `⚠️ No encontré el rol **${game.roleName}**. Un admin debe ejecutar \`/setup-juegos\`.`,
      );
      continue;
    }

    const wanted = selected.has(game.key);
    try {
      if (wanted && !member.roles.cache.has(role.id)) {
        await member.roles.add(role, 'Selector multijuego LIGOLEYEN');
      } else if (!wanted && member.roles.cache.has(role.id)) {
        await member.roles.remove(role, 'Selector multijuego LIGOLEYEN');
      }
    } catch (error) {
      logger.warn('No se pudo sincronizar un rol del selector multijuego', {
        userId: member.id,
        role: game.roleName,
        error,
      });
      warnings.push(`⚠️ No pude sincronizar el rol **${game.roleName}** (jerarquía de roles).`);
      continue;
    }

    if (wanted) {
      activeLines.push(
        `${game.selectEmoji} **${game.roleName}** — desbloqueado: ${game.chatChannelName}, ${game.lfgChannelName}, voz ${game.generalVoiceChannelName} y CREAR PERSONALIZADO.`,
      );
    }
  }

  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('🎮 Selector multijuego · LIGOLEYEN')
    .setDescription(
      activeLines.length > 0
        ? ['✅ Juegos activos:', '', ...activeLines].join('\n')
        : 'No quedaste con ningún rol de juego activo.',
    )
    .setFooter({ text: 'Actualiza tu selección cuando quieras en el panel' })
    .setTimestamp(new Date());
  if (warnings.length > 0) {
    embed.addFields({ name: 'Avisos', value: warnings.join('\n'), inline: false });
  }

  await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

// ── Salas de voz temporales Join-to-Create por categoría ────────────────────

/** Inactividad mínima antes de borrar una sala temporal (30 s). */
const GAME_VOICE_EMPTY_MS = 30_000;

/**
 * Registro en memoria de una sala temporal: identificado por `channelId`
 * (nunca por nombre) con su dueño, categoría padre, anuncio publicado y el
 * temporizador de 30 s pendiente de borrado. Sincronizado con Neon
 * (`game_voice_rooms`) para sobrevivir a reinicios de Render.
 */
interface GameVoiceRoomRecord {
  ownerId: string;
  categoryId: string | null;
  announceChannelId?: string;
  announceMessageId?: string;
  /** Temporizador de 30 s programado al quedarse vacía (cancelable). */
  deleteTimer?: NodeJS.Timeout;
  /** Momento (ms) en el que la sala quedó vacía (respaldo del barrido). */
  emptySince?: number;
}

/**
 * Salas de voz temporales de los juegos: al entrar a cualquiera de los canales
 * disparador `╠-🔊・CREAR PERSONALIZADO` (hub) o `╠─🔊・CREAR PERSONALIZADO`
 * (subcomunidad VALORANT) se crea `🔊 Sala de <displayName>`
 * privada en la MISMA categoría (`@everyone` y rol del juego ven pero no
 * pueden conectarse; creador y bot con Connect + ManageChannels +
 * MoveMembers) y se publica un anuncio `🔊 Sala privada de <usuario>` con
 * botón «Pedir permiso» (`vc_request:<channelId>`) en el chat-* de la
 * categoría. Al vaciarse se programa un temporizador de 30 s que re-verifica
 * `members.size === 0`, elimina el canal, marca el anuncio como cerrado
 * (botón deshabilitado) y borra el registro.
 *
 * El registro vive en memoria (Map por channelId) y en Neon
 * (`game_voice_rooms`): tras un reinicio de Render el barrido recarga el
 * registro y SOLO toca canales registrados, de modo que los canales fijos
 * del servidor nunca se borran.
 */
export class GameVoiceRoomService {
  /** Registro en memoria de salas temporales, sincronizado con Neon. */
  private readonly rooms = new Map<string, GameVoiceRoomRecord>();
  private sweeperTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(private readonly options: { context: BotContext }) {}

  /**
   * voiceStateUpdate: disparador CREAR PERSONALIZADO → sala nueva; entrada a
   * sala registrada → cancela el temporizador de borrado; salida que deja la
   * sala vacía → programa el borrado automático a los 30 s.
   */
  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const member = newState.member;
    if (!member) return;

    const newChannel = newState.channel;

    // 1) Humano entrando a un disparador `╠-🔊・CREAR PERSONALIZADO` (y no
    //    moviéndose dentro del mismo canal): crea la sala temporal y lo mueve.
    if (
      !member.user.bot &&
      newChannel &&
      newChannel.type === ChannelType.GuildVoice &&
      CUSTOM_VOICE_TRIGGER_NAMES.some(
        (triggerName) =>
          normalizeChannelName(newChannel.name) === normalizeChannelName(triggerName),
      ) &&
      oldState?.channel?.id !== newChannel.id
    ) {
      await this.createTempRoom(newChannel.guild, newChannel.parentId, member);
    }

    // 2) Alguien entró a una sala registrada: cancela el temporizador de
    //    borrado pendiente y reinicia el contador de vacíos en Neon.
    if (newChannel && this.rooms.has(newChannel.id)) {
      this.cancelDeleteTimer(newChannel.id);
      await this.options.context.database
        .clearGameVoiceRoomEmpty(newChannel.id)
        .catch(() => undefined);
    }

    // 3) Miembro sale o cambia de canal: si la sala temporal anterior quedó
    //    con 0 miembros, programa el borrado automático tras 30 s.
    const oldChannel = oldState?.channel ?? null;
    if (oldChannel && this.rooms.has(oldChannel.id)) {
      const channel = await this.resolveVoiceChannel(oldChannel.id);
      if (!channel) {
        // Canal borrado a mano mientras tanto: cerrar registro + anuncio.
        await this.closeRoom(oldChannel.id, 'LOLSITO: sala temporal de juego ya no existe');
        return;
      }
      if (channel.members.size === 0) {
        await this.scheduleEmptyDelete(channel.id);
      } else {
        this.cancelDeleteTimer(channel.id);
        await this.options.context.database
          .clearGameVoiceRoomEmpty(channel.id)
          .catch(() => undefined);
      }
    }
  }

  /**
   * Limpieza al arrancar (`ready`): recarga el registro desde Neon y, tras
   * escanear las categorías de juegos, elimina DE INMEDIATO cualquier sala
   * temporal registrada que esté vacía (`members.size === 0`). Solo toca IDs
   * registrados: los canales fijos nunca se borran.
   */
  async cleanupEmptyRoomsOnReady(): Promise<void> {
    const context = this.options.context;
    try {
      this.hydrateRoomsFromDatabase();

      const gameCategoryNames = new Set([
        ...GAME_HUB_GAMES.map((game) => normalizeChannelName(game.categoryName)),
        ...VALORANT_CATEGORY_NAMES.map((name) => normalizeChannelName(name)),
      ]);
      for (const guild of context.client.guilds.cache.values()) {
        let channels: (GuildBasedChannel | null)[] = [...guild.channels.cache.values()];
        if (channels.length === 0) {
          const fetched = await guild.channels.fetch().catch(() => null);
          if (fetched) channels = [...fetched.values()];
        }
        for (const channel of channels) {
          if (!channel || channel.type !== ChannelType.GuildVoice || !channel.parentId) continue;
          const parent = channels.find((candidate) => candidate?.id === channel.parentId);
          if (!parent || parent.type !== ChannelType.GuildCategory) continue;
          if (!gameCategoryNames.has(normalizeChannelName(parent.name))) continue;
          // Solo salas registradas por el bot (nunca canales fijos).
          if (!this.rooms.has(channel.id)) continue;
          if (channel.members.size === 0) {
            logger.info('Sala temporal de juego vacía al arrancar; eliminando de inmediato', {
              channelId: channel.id,
            });
            await this.closeRoom(channel.id, 'LOLSITO: sala temporal de juego vacía al reiniciar');
          }
        }
      }
    } catch (error) {
      logger.warn('Falló la limpieza de salas temporales de juegos al arrancar', { error });
    }
  }

  /** Inicia el barrido de respaldo: pasada inmediata + cada 30 s. */
  startSweeper(): void {
    if (this.sweeperTimer) return;
    void this.sweepGameVoiceRooms();
    this.sweeperTimer = setInterval(() => void this.sweepGameVoiceRooms(), GAME_VOICE_SWEEP_MS);
    this.sweeperTimer.unref?.();
    logger.info('Sweeper de salas temporales de juegos iniciado', {
      intervalMs: GAME_VOICE_SWEEP_MS,
    });
  }

  stopSweeper(): void {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
    for (const record of this.rooms.values()) {
      if (record.deleteTimer) clearTimeout(record.deleteTimer);
      record.deleteTimer = undefined;
    }
  }

  /** Crea la sala temporal privada y publica el anuncio con botón. */
  private async createTempRoom(
    guild: Guild,
    parentId: string | null,
    member: GuildMember,
  ): Promise<void> {
    try {
      const me = guild.members.me;
      const roomName = truncate(`🔊 Sala de ${member.displayName}`, 60);
      const gameRole = this.resolveGameRole(guild, parentId);
      const overwrites: OverwriteData[] = [
        // @everyone: VE la sala (para pedir acceso) pero NO puede conectarse.
        {
          id: guild.roles.everyone.id,
          allow: [PermissionFlagsBits.ViewChannel],
          deny: [PermissionFlagsBits.Connect],
        },
      ];
      if (gameRole) {
        // Rol del juego: igual (anula el Connect que hereda de la categoría).
        overwrites.push({
          id: gameRole.id,
          allow: [PermissionFlagsBits.ViewChannel],
          deny: [PermissionFlagsBits.Connect],
        });
      }
      // Creador: ve, habla y gestiona su sala (mover miembros y permisos).
      overwrites.push({
        id: member.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.Connect,
          PermissionFlagsBits.Speak,
          PermissionFlagsBits.ManageChannels,
          PermissionFlagsBits.MoveMembers,
        ],
        deny: [],
      });
      if (me) {
        // Bot: control total (mover, permisos, borrado por el temporizador).
        overwrites.push({
          id: me.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.MoveMembers,
          ],
          deny: [],
        });
      }

      const room = await guild.channels.create({
        name: roomName,
        type: ChannelType.GuildVoice,
        parent: parentId,
        permissionOverwrites: overwrites,
      });

      // Mueve al creador a su nueva sala.
      await member.voice?.setChannel(room).catch(() => undefined);

      this.rooms.set(room.id, { ownerId: member.id, categoryId: parentId });
      await this.options.context.database
        .registerGameVoiceRoom({
          channelId: room.id,
          guildId: guild.id,
          ownerId: member.id,
          categoryId: parentId,
        })
        .catch((error: unknown) =>
          logger.warn('No se pudo registrar la sala temporal de juego en Neon', {
            channelId: room.id,
            error,
          }),
        );

      logger.info('Sala temporal de juego creada (Join-to-Create)', {
        guildId: guild.id,
        channelId: room.id,
        creatorId: member.id,
        parentId,
      });

      // Anuncio con botón «Pedir permiso» en el chat-* de la misma categoría.
      await this.publishRoomAnnouncement(guild, room, member);
    } catch (error) {
      logger.warn('No se pudo crear la sala temporal de juego', {
        guildId: guild.id,
        creatorId: member.id,
        error,
      });
    }
  }

  /** Rol del juego dueño de la categoría (para negar el Connect heredado). */
  private resolveGameRole(guild: Guild, categoryId: string | null): Role | null {
    if (!categoryId) return null;
    const category = guild.channels.cache.get(categoryId);
    if (!category || category.type !== ChannelType.GuildCategory) return null;
    const game = GAME_HUB_GAMES.find(
      (candidate) =>
        normalizeChannelName(candidate.categoryName) === normalizeChannelName(category.name),
    );
    if (!game) return null;
    return guild.roles.cache.find((role) => role.name === game.roleName) ?? null;
  }

  /**
   * Publica el embed `🔊 Sala privada de <usuario>` con el botón
   * `vc_request:<channelId>` en el canal de texto principal (`chat-*`) de la
   * misma categoría padre y guarda el anuncio en el registro (memoria + Neon).
   */
  private async publishRoomAnnouncement(
    guild: Guild,
    room: VoiceChannel,
    creator: GuildMember,
  ): Promise<void> {
    try {
      const chat = await this.findGameChatChannel(guild, room.parentId);
      if (!chat) {
        logger.warn('No se encontró el canal chat-* de la categoría para el anuncio', {
          guildId: guild.id,
          categoryId: room.parentId,
        });
        return;
      }

      const embed = new EmbedBuilder()
        .setColor(COLORS.brand)
        .setTitle(`🔊 Sala privada de ${creator.displayName}`)
        .setDescription(
          [
            `Creada por ${creator} al entrar a la voz *CREAR PERSONALIZADO*.`,
            '',
            '¿Quieres entrar? Pulsa **🙋 Pedir permiso**: si estás en voz entrarás al instante; si no, el dueño recibirá ✅/❌ para aprobarte.',
            '',
            'La sala se elimina automáticamente **30 segundos** después de quedarse vacía.',
          ].join('\n'),
        )
        .setFooter({ text: 'LOLSITO · salas temporales de juegos' })
        .setTimestamp(new Date());

      const components = [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`vc_request:${room.id}`)
            .setLabel('Pedir permiso')
            .setEmoji('🙋')
            .setStyle(ButtonStyle.Success),
        ),
      ];

      const message = await chat.send({
        embeds: [embed],
        components,
        allowedMentions: { users: [creator.id] },
      });

      const record = this.rooms.get(room.id);
      if (record) {
        record.announceChannelId = chat.id;
        record.announceMessageId = message.id;
      }
      await this.options.context.database
        .setGameVoiceRoomAnnouncement(room.id, chat.id, message.id)
        .catch((error: unknown) =>
          logger.warn('No se pudo guardar el anuncio de la sala temporal en Neon', {
            channelId: room.id,
            error,
          }),
        );

      logger.info('Anuncio de sala temporal publicado en el chat de la categoría', {
        guildId: guild.id,
        channelId: room.id,
        announcementChannelId: chat.id,
        announcementMessageId: message.id,
      });
    } catch (error) {
      logger.warn('No se pudo publicar el anuncio de la sala temporal', {
        channelId: room.id,
        error,
      });
    }
  }

  /** Canal de texto `chat-*` dentro de la categoría padre (caché → fetch). */
  private async findGameChatChannel(
    guild: Guild,
    parentId: string | null,
  ): Promise<TextChannel | null> {
    if (!parentId) return null;
    const scan = (channels: readonly (GuildBasedChannel | null)[]): TextChannel | null => {
      for (const channel of channels) {
        if (
          channel &&
          channel.type === ChannelType.GuildText &&
          channel.parentId === parentId &&
          normalizeChannelName(channel.name).includes('chat')
        ) {
          return channel;
        }
      }
      return null;
    };

    const cached = scan([...guild.channels.cache.values()]);
    if (cached) return cached;
    const fetched = await guild.channels.fetch().catch(() => null);
    return fetched ? scan([...fetched.values()]) : null;
  }

  /** Programa el temporizador de 30 s para una sala temporal vacía. */
  private async scheduleEmptyDelete(channelId: string): Promise<void> {
    const record = this.rooms.get(channelId);
    if (!record) return;
    if (!record.deleteTimer) {
      record.emptySince = Date.now();
      record.deleteTimer = setTimeout(() => {
        record.deleteTimer = undefined;
        void this.finalizeEmptyRoom(channelId);
      }, GAME_VOICE_EMPTY_MS);
      record.deleteTimer.unref?.();
    }
    await this.options.context.database
      .markGameVoiceRoomEmpty(channelId)
      .catch(() => undefined);
    logger.info('Sala temporal de juego vacía; borrado automático en 30 s', { channelId });
  }

  /** Cancela el temporizador de borrado pendiente (entró alguien de nuevo). */
  private cancelDeleteTimer(channelId: string): void {
    const record = this.rooms.get(channelId);
    if (!record?.deleteTimer) return;
    clearTimeout(record.deleteTimer);
    record.deleteTimer = undefined;
    record.emptySince = undefined;
  }

  /**
   * Callback del temporizador de 30 s: re-verifica `members.size === 0` antes
   * de cerrar la sala (si volvió a entrar alguien, se cancela el borrado).
   */
  private async finalizeEmptyRoom(channelId: string): Promise<void> {
    const channel = await this.resolveVoiceChannel(channelId);
    if (channel && channel.members.size > 0) {
      this.cancelDeleteTimer(channelId);
      await this.options.context.database
        .clearGameVoiceRoomEmpty(channelId)
        .catch(() => undefined);
      return;
    }
    await this.closeRoom(channelId, 'LOLSITO: sala temporal de juego vacía 30 s');
  }

  /**
   * Cierra una sala temporal: borra el canal de voz (tolerando 10003/50013),
   * marca el anuncio como cerrado con el botón deshabilitado (tolerando
   * 10008) y borra el registro en memoria + Neon. Nunca lanza; devuelve
   * false si el canal no pudo borrarse (se conserva el registro para
   * reintentar en el próximo barrido).
   */
  private async closeRoom(channelId: string, reason: string): Promise<boolean> {
    const context = this.options.context;
    this.cancelDeleteTimer(channelId);

    let channelStepOk = true;
    const channel = await this.resolveVoiceChannel(channelId);
    if (channel) {
      try {
        await channel.delete(reason);
      } catch (error) {
        const code = getDiscordErrorCode(error);
        if (code === 10003 || code === 50013) {
          logger.warn('La sala temporal de juego ya no existe o sin permisos para borrarla', {
            channelId,
            code,
          });
        } else {
          channelStepOk = false;
          logger.warn('No se pudo borrar la sala temporal de juego', { channelId, error });
        }
      }
    }

    if (!channelStepOk) {
      logger.warn('Se conserva el registro de la sala para reintentar el cierre', { channelId });
      return false;
    }

    // Anuncio: marcar la sala como cerrada y deshabilitar el botón.
    await this.markAnnouncementClosed(channelId);

    this.rooms.delete(channelId);
    await context.database.deleteGameVoiceRoom(channelId).catch(() => undefined);
    logger.info('Sala temporal de juego eliminada', { channelId });
    return true;
  }

  /** Edita el anuncio publicado: «🔴 Sala cerrada» sin botones (10008 ok). */
  private async markAnnouncementClosed(channelId: string): Promise<void> {
    const context = this.options.context;
    const record = this.rooms.get(channelId);
    let announceChannelId = record?.announceChannelId;
    let announceMessageId = record?.announceMessageId;
    if (!announceChannelId || !announceMessageId) {
      const row = await context.database.getGameVoiceRoom(channelId).catch(() => null);
      announceChannelId = row?.announceChannelId ?? undefined;
      announceMessageId = row?.announceMessageId ?? undefined;
    }
    if (!announceChannelId || !announceMessageId) return;
    try {
      const channel = await context.client.channels
        .fetch(announceChannelId)
        .catch(() => null);
      if (!channel || !channel.isSendable()) return;
      const message = await channel.messages.fetch(announceMessageId).catch(() => null);
      if (!message) return; // 10008: el anuncio ya no existe.
      await message.edit({
        embeds: [
          new EmbedBuilder()
            .setColor(COLORS.neutral)
            .setTitle('🔴 Sala cerrada')
            .setDescription(
              `La sala <#${channelId}> se quedó vacía y fue eliminada automáticamente.`,
            )
            .setTimestamp(new Date()),
        ],
        components: [],
      });
    } catch (error) {
      logger.warn('No se pudo marcar el anuncio de la sala como cerrado', {
        channelId,
        error,
      });
    }
  }

  /**
   * Barrido de respaldo: recarga el registro desde Neon (los reinicios de
   * Render no pierden el conteo) y cierra las salas registradas vacías ≥ 30 s.
   * Solo toca IDs registrados: los canales fijos nunca se borran.
   */
  private async sweepGameVoiceRooms(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const db = this.options.context.database;
      await this.hydrateRoomsFromDatabase();

      for (const channelId of [...this.rooms.keys()]) {
        try {
          const channel = await this.resolveVoiceChannel(channelId);
          if (!channel) {
            // El canal ya no existe: limpiar registro + anuncio huérfano.
            await this.markAnnouncementClosed(channelId);
            this.rooms.delete(channelId);
            await db.deleteGameVoiceRoom(channelId).catch(() => undefined);
            continue;
          }
          if (channel.members.size > 0) {
            this.cancelDeleteTimer(channelId);
            continue;
          }
          // Vacía: si no hay temporizador en memoria (p. ej. tras un
          // reinicio), empieza a contar desde ahora; pasados los 30 s, cierra.
          const record = this.rooms.get(channelId);
          if (!record || record.deleteTimer) continue;
          if (record.emptySince === undefined) {
            record.emptySince = Date.now();
            await db.markGameVoiceRoomEmpty(channelId).catch(() => undefined);
            continue;
          }
          if (Date.now() - record.emptySince >= GAME_VOICE_EMPTY_MS) {
            await this.finalizeEmptyRoom(channelId);
          }
        } catch (error) {
          logger.warn('Falló el barrido de una sala temporal de juego; se reintentará', {
            channelId,
            error,
          });
        }
      }
    } catch (error) {
      logger.error('Falló el barrido de salas temporales de juegos', { error });
    } finally {
      this.sweeping = false;
    }
  }

  /** Completa el Map en memoria con las salas registradas que falten. */
  private async hydrateRoomsFromDatabase(): Promise<void> {
    try {
      const rooms = await this.options.context.database.listGameVoiceRooms();
      for (const room of rooms) {
        if (this.rooms.has(room.channelId)) continue;
        this.rooms.set(room.channelId, {
          ownerId: room.ownerId,
          categoryId: room.categoryId,
          announceChannelId: room.announceChannelId ?? undefined,
          announceMessageId: room.announceMessageId ?? undefined,
          emptySince: room.emptySince ? room.emptySince.getTime() : undefined,
        });
      }
    } catch (error) {
      logger.warn('No se pudo recargar el registro de salas temporales de juegos', { error });
    }
  }

  /** Resuelve un canal de voz por ID (caché → fetch; null si ya no existe). */
  private async resolveVoiceChannel(channelId: string): Promise<VoiceChannel | null> {
    const context = this.options.context;
    for (const guild of context.client.guilds.cache.values()) {
      const cached = guild.channels.cache.get(channelId);
      if (cached && cached.type === ChannelType.GuildVoice) return cached;
    }
    const guild = context.client.guilds.cache.get(context.config.discordGuildId);
    if (!guild) return null;
    const fetched = await guild.channels.fetch(channelId).catch(() => null);
    return fetched && fetched.type === ChannelType.GuildVoice ? fetched : null;
  }
}

// ── Botones de solicitud de acceso (vc_request / vc_approve / vc_deny) ──────

/**
 * Router global de `interactionCreate` para los botones de las salas
 * temporales de juegos:
 * - `vc_request:<channelId>` — «Pedir permiso» del anuncio: si el solicitante
 *   está conectado a algún canal de voz entra al instante; si no, el dueño
 *   recibe ✅/❌ por DM (o mención en el chat de la categoría).
 * - `vc_approve:<channelId>:<requesterId>` / `vc_deny:<channelId>:<requesterId>`
 *   — solo el dueño (`ownerId` registrado) decide; al aprobar se concede
 *   Connect + ViewChannel y se mueve al solicitante si está en voz.
 */
export async function handleGameVoiceRoomButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const [action, channelId, requesterId] = interaction.customId.split(':');
  if (action === 'vc_request' && channelId) {
    await handleVoiceRoomRequest(interaction, context, channelId);
    return;
  }
  if ((action === 'vc_approve' || action === 'vc_deny') && channelId && requesterId) {
    await handleVoiceRoomDecision(interaction, context, action, channelId, requesterId);
    return;
  }
  await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
}

/** Botón «Pedir permiso» del anuncio de la sala temporal. */
async function handleVoiceRoomRequest(
  interaction: ButtonInteraction,
  context: BotContext,
  channelId: string,
): Promise<void> {
  let room: GameVoiceRoom | null;
  try {
    room = await context.database.getGameVoiceRoom(channelId);
  } catch (error) {
    logger.warn('No se pudo leer la sala temporal de juego', { channelId, error });
    await interaction.reply({
      content: '⚠️ No pude leer la sala. Inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!room) {
    await interaction.reply({ content: '🔒 Esta sala ya no existe.', flags: MessageFlags.Ephemeral });
    return;
  }

  const guild =
    context.client.guilds.cache.get(room.guildId) ??
    (await context.client.guilds.fetch(room.guildId).catch(() => null));
  const channel =
    guild &&
    (guild.channels.cache.get(channelId) ??
      (await guild.channels.fetch(channelId).catch(() => null)));
  if (!guild || !channel || channel.type !== ChannelType.GuildVoice) {
    // La sala ya no existe: deshabilitar el botón del anuncio publicado.
    await closeVoiceRoomAnnouncement(context, channelId);
    await interaction.reply({ content: '🔒 Esta sala ya no existe.', flags: MessageFlags.Ephemeral });
    return;
  }

  // 1) Solicitante conectado a algún canal de voz: acceso directo + movimiento.
  const requester = await guild.members.fetch(interaction.user.id).catch(() => null);
  if (requester?.voice?.channel) {
    try {
      await channel.permissionOverwrites.edit(interaction.user.id, {
        Connect: true,
        ViewChannel: true,
      });
      await requester.voice.setChannel(channel).catch(() => undefined);
      await interaction.reply({
        content: `✅ ¡Acceso concedido! Te uniste a la sala <#${channelId}>.`,
        flags: MessageFlags.Ephemeral,
      });
      logger.info('Acceso concedido directamente a sala temporal (solicitante en voz)', {
        channelId,
        requesterId: interaction.user.id,
      });
    } catch (error) {
      logger.warn('No se pudo conceder acceso a la sala temporal de juego', {
        channelId,
        requesterId: interaction.user.id,
        error,
      });
      await interaction.reply({
        content: '⚠️ No pude darte acceso. Inténtalo de nuevo.',
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  // 2) Solicitante fuera de voz: el dueño decide con ✅/❌ (DM; fallback:
  //    mención en el chat de la categoría donde vive el anuncio).
  const ownerMember = await guild.members.fetch(room.ownerId).catch(() => null);
  const requestEmbed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('🙋 Solicitud de acceso')
    .setDescription(
      [
        `<@${interaction.user.id}> quiere entrar a la sala <#${channelId}>.`,
        '',
        '¿Lo dejas pasar?',
      ].join('\n'),
    )
    .setFooter({ text: 'LOLSITO · salas temporales de juegos' })
    .setTimestamp(new Date());
  const decisionComponents = buildVoiceRoomDecisionComponents(channelId, interaction.user.id);

  let notified = false;
  if (ownerMember) {
    try {
      const dm = await ownerMember.createDM();
      await dm.send({ embeds: [requestEmbed], components: decisionComponents });
      notified = true;
      logger.info('Solicitud de acceso enviada al dueño por DM', {
        channelId,
        ownerId: room.ownerId,
        requesterId: interaction.user.id,
      });
    } catch (error) {
      logger.warn('No se pudo enviar la solicitud al dueño por DM', {
        channelId,
        ownerId: room.ownerId,
        error,
      });
    }
  }
  if (!notified && room.announceChannelId) {
    try {
      const chat = await context.client.channels
        .fetch(room.announceChannelId)
        .catch(() => null);
      if (chat && chat.isSendable()) {
        await chat.send({
          content: `<@${room.ownerId}>`,
          embeds: [requestEmbed],
          components: decisionComponents,
          allowedMentions: { users: [room.ownerId] },
        });
        notified = true;
      }
    } catch (error) {
      logger.warn('No se pudo mencionar al dueño en el chat de la categoría', {
        channelId,
        error,
      });
    }
  }

  await interaction.reply({
    content: notified
      ? '📨 Tu solicitud fue enviada al dueño de la sala. Aceptar te dará acceso al instante.'
      : '⚠️ No pude avisar al dueño de la sala (no está en el servidor o cerró sus DMs).',
    flags: MessageFlags.Ephemeral,
  });
}

/** Botones ✅ Aceptar / ❌ Rechazar del aviso al dueño (DM o chat). */
function buildVoiceRoomDecisionComponents(
  channelId: string,
  requesterId: string,
): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`vc_approve:${channelId}:${requesterId}`)
        .setLabel('Aceptar')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`vc_deny:${channelId}:${requesterId}`)
        .setLabel('Rechazar')
        .setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
    ),
  ];
}

/** Decisión del dueño sobre una solicitud: `vc_approve` / `vc_deny`. */
async function handleVoiceRoomDecision(
  interaction: ButtonInteraction,
  context: BotContext,
  action: 'vc_approve' | 'vc_deny',
  channelId: string,
  requesterId: string,
): Promise<void> {
  let room: GameVoiceRoom | null;
  try {
    room = await context.database.getGameVoiceRoom(channelId);
  } catch (error) {
    logger.warn('No se pudo leer la sala temporal de juego', { channelId, error });
    await interaction.reply({
      content: '⚠️ No pude leer la sala. Inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!room) {
    await interaction.update({ content: '🔒 Esta sala ya no existe.', embeds: [], components: [] });
    return;
  }
  // Solo el dueño registrado de la sala puede aprobar/rechazar.
  if (room.ownerId !== interaction.user.id) {
    await interaction.reply({
      content: '⛔ Solo el dueño de la sala puede gestionar esta solicitud.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const guild =
    context.client.guilds.cache.get(room.guildId) ??
    (await context.client.guilds.fetch(room.guildId).catch(() => null));
  const channel =
    guild &&
    (guild.channels.cache.get(channelId) ??
      (await guild.channels.fetch(channelId).catch(() => null)));

  if (action === 'vc_deny') {
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.neutral)
          .setTitle('❌ Solicitud rechazada')
          .setDescription(`<@${requesterId}> no podrá entrar a la sala <#${channelId}>.`)
          .setTimestamp(new Date()),
      ],
      components: [],
    });
    // Best effort: avisar al solicitante por DM (50007 tolerado).
    const requester = guild ? await guild.members.fetch(requesterId).catch(() => null) : null;
    if (requester) {
      await requester
        .send(`❌ El dueño de la sala rechazó tu solicitud de acceso.`)
        .catch(() => undefined);
    }
    logger.info('Solicitud de acceso rechazada', { channelId, ownerId: room.ownerId, requesterId });
    return;
  }

  // vc_approve: concede Connect + ViewChannel y mueve al solicitante si está en voz.
  if (!guild || !channel || channel.type !== ChannelType.GuildVoice) {
    await interaction.update({ content: '🔒 Esta sala ya no existe.', embeds: [], components: [] });
    return;
  }
  try {
    await channel.permissionOverwrites.edit(requesterId, {
      Connect: true,
      ViewChannel: true,
    });
  } catch (error) {
    logger.warn('No se pudo conceder Connect al solicitante', { channelId, requesterId, error });
    await interaction.reply({
      content: '⚠️ No pude actualizar los permisos. Inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const requester = await guild.members.fetch(requesterId).catch(() => null);
  const moved = Boolean(requester?.voice?.channel);
  if (moved && requester?.voice) {
    await requester.voice.setChannel(channel).catch((error: unknown) =>
      logger.warn('No se pudo mover al solicitante a la sala', { channelId, requesterId, error }),
    );
  }

  await interaction.update({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.brand)
        .setTitle('✅ Acceso concedido')
        .setDescription(
          moved
            ? `<@${requesterId}> ya puede entrar a la sala <#${channelId}> y fue movido dentro.`
            : `<@${requesterId}> ya puede entrar a la sala <#${channelId}> cuando quiera.`,
        )
        .setTimestamp(new Date()),
    ],
    components: [],
  });
  logger.info('Solicitud de acceso aprobada', {
    channelId,
    ownerId: room.ownerId,
    requesterId,
    moved,
  });
}

/** Deshabilita el botón de un anuncio cuya sala ya no existe (10008 tolerado). */
async function closeVoiceRoomAnnouncement(context: BotContext, channelId: string): Promise<void> {
  try {
    const room = await context.database.getGameVoiceRoom(channelId).catch(() => null);
    if (!room?.announceChannelId || !room.announceMessageId) return;
    const channel = await context.client.channels
      .fetch(room.announceChannelId)
      .catch(() => null);
    if (!channel || !channel.isSendable()) return;
    const message = await channel.messages.fetch(room.announceMessageId).catch(() => null);
    if (!message) return;
    await message.edit({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.neutral)
          .setTitle('🔴 Sala cerrada')
          .setDescription('La sala ya no existe; el botón quedó deshabilitado.')
          .setTimestamp(new Date()),
      ],
      components: [],
    });
  } catch (error) {
    logger.warn('No se pudo deshabilitar el botón del anuncio de la sala', {
      channelId,
      error,
    });
  }
}
