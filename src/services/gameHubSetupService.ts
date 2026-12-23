import {
  ActionRowBuilder,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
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
import { getDiscordErrorCode } from './discordEventService.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/**
 * Hub multijuego de la comunidad (Roblox · TFT · Dofus Retro · Valorant):
 *
 * 1. Roles idempotentes por nombre exacto (sin `hoist`, `mentionable: true`).
 * 2. Auditoría de jerarquía: el rol más alto de LOLSITO debe estar por encima
 *    de los 4 roles de juego y tener ManageRoles + ManageChannels +
 *    MoveMembers; si falta algo, el resultado lleva avisos claros.
 * 3. Categorías + canales (chat de comunidad, LFG, voz Join-to-Create y voz
 *    general fija) con `permissionOverwrites` bloqueados para `@everyone` y
 *    abiertos solo para el rol del juego + el bot. Los canales existentes se
 *    reutilizan/buscan por nombre y se sincronizan con `lockPermissions()`.
 * 4. Salas de voz temporales Join-to-Create: al entrar a
 *    `╠-🔊・CREAR PERSONALIZADO` se crea `🔊 Sala de <displayName>` en la misma
 *    categoría; al vaciarse se borra. Los IDs activos viven en memoria y en
 *    Neon (`game_voice_rooms`) para sobrevivir a reinicios SIN borrar nunca
 *    canales fijos (solo se borran canales registrados).
 * 5. Panel `LIGOLEYEN · Juegos de la Comunidad` con select
 *    `game_roles_select` en el canal de roles fijo `1557863298567766036`.
 *
 * NUNCA se tocan los canales fijos de LoL (categoría de voz LoL,
 * 1557863302510411829, 1557891661445603428, #chat-ligoleyen, hub de eventos,
 * cronicas-grieta): este servicio solo crea/busca sus propios canales por
 * nombre dentro de sus 4 categorías.
 */

/** Canal fijo de roles donde vive el panel multijuego (no se renombra ni se toca su estructura). */
export const GAME_ROLES_CHANNEL_ID = '1557863298567766036';

/** CustomId del selector multi-juego del panel. */
export const GAME_ROLES_SELECT_CUSTOM_ID = 'game_roles_select';

/** Título del embed del panel (se usa para encontrarlo y editarlo, no duplicarlo). */
export const GAME_ROLES_PANEL_TITLE = 'LIGOLEYEN · Juegos de la Comunidad';

/** Nombre del canal disparador Join-to-Create (idéntico en las 4 categorías). */
export const CUSTOM_VOICE_TRIGGER_NAME = '╠-🔊・CREAR PERSONALIZADO';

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

/** Los 4 juegos adicionales del hub (el hub de LoL existente no se toca). */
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
  {
    key: 'valorant',
    roleName: 'Valorant',
    roleColor: 0xff4655,
    selectEmoji: '🎯',
    selectDescription: 'Rol, chat, buscar grupo y voz dedicada de Valorant',
    categoryName: '🎯 • VALORANT',
    chatChannelName: '╠-💬chat-valorant',
    lfgChannelName: '╠-🔎buscar-grupo-valorant',
    customVoiceChannelName: CUSTOM_VOICE_TRIGGER_NAME,
    generalVoiceChannelName: '╚-🔊・GENERAL VALORANT',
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

/**
 * Salas de voz temporales de los juegos: al entrar a cualquiera de los 4
 * canales `╠-🔊・CREAR PERSONALIZADO` se crea `🔊 Sala de <displayName>` en la
 * MISMA categoría (heredando sus permisos) con ManageChannels + MoveMembers
 * para el creador. Al vaciarse (`members.size === 0`) se borra de forma
 * segura (10003/50013 tolerados).
 *
 * Los IDs activos se guardan en memoria y en Neon (`game_voice_rooms`): tras
 * un reinicio de Render el barrido recarga el registro y SOLO toca canales
 * registrados, de modo que los canales fijos del servidor nunca se borran.
 */
export class GameVoiceRoomService {
  /** Registro en memoria de salas temporales creadas por el bot. */
  private readonly tempRoomIds = new Set<string>();
  private sweeperTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(private readonly options: { context: BotContext }) {}

  /** voiceStateUpdate: disparador CREAR PERSONALIZADO → sala nueva; vacíos → borrar. */
  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const member = newState.member;
    if (!member || member.user.bot) return;

    const newChannel = newState.channel;

    // 1) Humano entrando a un disparador `╠-🔊・CREAR PERSONALIZADO` (y no
    //    moviéndose dentro del mismo canal): crea la sala temporal y lo mueve.
    if (
      newChannel &&
      newChannel.type === ChannelType.GuildVoice &&
      normalizeChannelName(newChannel.name) === normalizeChannelName(CUSTOM_VOICE_TRIGGER_NAME) &&
      oldState?.channel?.id !== newChannel.id
    ) {
      await this.createTempRoom(newChannel.guild, newChannel.parentId, member);
    }

    // 2) Salas temporales registradas que quedaron vacías: borrar.
    const oldChannel = oldState?.channel ?? null;
    const affected = new Set<string>();
    if (newChannel && this.tempRoomIds.has(newChannel.id)) affected.add(newChannel.id);
    if (oldChannel && this.tempRoomIds.has(oldChannel.id)) affected.add(oldChannel.id);
    for (const channelId of affected) {
      const channel = await this.resolveVoiceChannel(channelId);
      if (!channel) {
        this.tempRoomIds.delete(channelId);
        await this.options.context.database
          .deleteGameVoiceRoom(channelId)
          .catch(() => undefined);
        continue;
      }
      if (channel.members.size === 0) await this.deleteTempRoom(channel);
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
  }

  /** Crea la sala temporal en la misma categoría del disparador y mueve al creador. */
  private async createTempRoom(
    guild: Guild,
    parentId: string | null,
    member: GuildMember,
  ): Promise<void> {
    try {
      const me = guild.members.me;
      const roomName = truncate(`🔊 Sala de ${member.displayName}`, 60);
      const overwrites: OverwriteData[] = [
        // Creador: ve, habla y gestiona su sala (mover miembros y permisos).
        {
          id: member.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.MoveMembers,
          ],
          deny: [],
        },
      ];
      if (me) {
        // Bot: control total (mover, borrar por el barrido).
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
      // Sin overwrite de @everyone: la sala HEREDA los permisos de la
      // categoría (oculta para quien no tiene el rol del juego).

      const room = await guild.channels.create({
        name: roomName,
        type: ChannelType.GuildVoice,
        parent: parentId,
        permissionOverwrites: overwrites,
      });

      // Mueve al creador a su nueva sala.
      await member.voice?.setChannel(room).catch(() => undefined);

      this.tempRoomIds.add(room.id);
      await this.options.context.database
        .registerGameVoiceRoom({ channelId: room.id, guildId: guild.id, ownerId: member.id })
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
    } catch (error) {
      logger.warn('No se pudo crear la sala temporal de juego', {
        guildId: guild.id,
        creatorId: member.id,
        error,
      });
    }
  }

  /** Borra una sala temporal vacía; tolera 10003/50013 y limpia el registro. */
  private async deleteTempRoom(channel: VoiceChannel): Promise<void> {
    this.tempRoomIds.delete(channel.id);
    try {
      await channel.delete('LOLSITO: sala temporal de juego vacía');
      logger.info('Sala temporal de juego eliminada (vacía)', { channelId: channel.id });
    } catch (error) {
      const code = getDiscordErrorCode(error);
      if (code === 10003 || code === 50013) {
        logger.warn('La sala temporal de juego ya no existe o sin permisos para borrarla', {
          channelId: channel.id,
          code,
        });
      } else {
        logger.warn('No se pudo borrar la sala temporal de juego', {
          channelId: channel.id,
          error,
        });
        // Se conserva el registro para reintentar en el próximo barrido.
        this.tempRoomIds.add(channel.id);
        return;
      }
    }
    await this.options.context.database.deleteGameVoiceRoom(channel.id).catch(() => undefined);
  }

  /**
   * Barrido de respaldo: recarga el registro desde Neon (los reinicios de
   * Render no pierden el conteo) y borra las salas registradas que quedaron
   * vacías. Solo toca IDs registrados: los canales fijos nunca se borran.
   */
  private async sweepGameVoiceRooms(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const db = this.options.context.database;
      try {
        const rooms = await db.listGameVoiceRooms();
        for (const room of rooms) this.tempRoomIds.add(room.channelId);
      } catch (error) {
        logger.warn('No se pudo recargar el registro de salas temporales de juegos', { error });
      }

      for (const channelId of [...this.tempRoomIds]) {
        try {
          const channel = await this.resolveVoiceChannel(channelId);
          if (!channel) {
            // El canal ya no existe: limpiar el registro.
            this.tempRoomIds.delete(channelId);
            await db.deleteGameVoiceRoom(channelId).catch(() => undefined);
            continue;
          }
          if (channel.members.size === 0) await this.deleteTempRoom(channel);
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