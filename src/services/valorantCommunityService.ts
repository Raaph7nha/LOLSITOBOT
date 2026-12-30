import {
  ChannelType,
  PermissionFlagsBits,
  type CategoryChannel,
  type ForumChannel,
  type Guild,
  type GuildBasedChannel,
  type NonThreadGuildBasedChannel,
  type OverwriteData,
} from 'discord.js';
import type { BotDatabase } from '../db/database.js';
import { logger } from '../utils/logger.js';

/**
 * Subcomunidad abierta `🎯 · VALORANT` (mismo estilo visual y permisos
 * abiertos que la categoría principal `💗 · LIGOLEYEN`):
 *
 * 1. Categoría `🎯 · VALORANT` con `ViewChannel: true` para `@everyone`
 *    (se quita cualquier bloqueo privado previo al reemplazar los
 *    `permissionOverwrites` y se sincronizan los permisos en sus canales).
 * 2. Los canales existentes se conservan SIN duplicar: se buscan por nombre
 *    canónico o por alias legacy, se renombra al formato visual de prefijos
 *    (`╠─💬・`, `╠─🔍・`, `╠─🔊・`, `╚─🔊・`) y se mueve a la categoría.
 * 3. Canales faltantes creados de forma idempotente:
 *    `╠─💬・reportes-valorant`, `╠─📘・premier-torneos`,
 *    `╠─💬・cronicas-valorant` (foro, espejo de `cronicas-grieta`),
 *    `╠─🤖・scouting-valorant` y `╠─💬・comandos-valorant`.
 * 4. Los IDs quedan guardados en `bot_channels` (Neon) con las claves
 *    `valorant_reports`, `valorant_forum`, `valorant_scouting` y
 *    `valorant_category` para que el poller y los reportes de VALORANT
 *    publiquen en los canales nuevos. `1557880079407906909` queda solo como
 *    histórico; el fallback vigente es el canal de alertas/reportes
 *    `1583450880940965999` mientras no se corra `/setup valorant`.
 *
 * Nunca lanza: cada fallo parcial queda como aviso en el resultado (el
 * comando `/setup valorant` lo muestra al admin).
 */

/** Nombre canónico de la categoría de la subcomunidad (punto medio `·`). */
export const VALORANT_CATEGORY_NAME = '🎯 · VALORANT';

/** Nombre legacy de la categoría (creada por `/setup juegos`; se renombra). */
export const VALORANT_CATEGORY_NAME_LEGACY = '🎯 • VALORANT';

/** Variantes de nombre de la categoría que se aceptan al buscar/adoptar. */
export const VALORANT_CATEGORY_NAMES: readonly string[] = [
  VALORANT_CATEGORY_NAME,
  VALORANT_CATEGORY_NAME_LEGACY,
];

/** Nombre canónico del disparador Join-to-Create de VALORANT. */
export const VALORANT_VOICE_TRIGGER_NAME = '╠─🔊・CREAR PERSONALIZADO';

/** Nombre legacy del disparador de VALORANT (formato `╠-` del hub antiguo). */
export const VALORANT_VOICE_TRIGGER_NAME_LEGACY = '╠-🔊・CREAR PERSONALIZADO';

/** Especificación de un canal de la subcomunidad VALORANT. */
export interface ValorantChannelSpec {
  /** Nombre canónico con el formato visual de prefijos. */
  name: string;
  /** Nombres legacy que se adoptan y renombran (evita duplicados). */
  aliases: readonly string[];
  /** Tipo de canal esperado. */
  type: ChannelType.GuildText | ChannelType.GuildVoice | ChannelType.GuildForum;
  /** Clave `bot_channels` donde se guarda el ID (`null` = no se registra). */
  botChannelKey: string | null;
  /** `true` = solo lectura para miembros (LOLSITO conserva la escritura). */
  readOnly: boolean;
  /**
   * `true` = la búsqueda se limita a la categoría VALORANT (evita adoptar el
   * disparador `CREAR PERSONALIZADO` de otra categoría de juego).
   */
  categoryScoped: boolean;
}

/**
 * Canales de la subcomunidad `🎯 · VALORANT` en orden visual: los 4 canales
 * existentes (chat, LFG, voz Join-to-Create y voz general) conservados con el
 * formato de prefijos + los 5 canales nuevos de reportes/foro/scouting.
 */
export const VALORANT_COMMUNITY_CHANNELS: readonly ValorantChannelSpec[] = [
  {
    name: '╠─💬・chat-valorant',
    aliases: ['╠-💬chat-valorant', 'chat-valorant'],
    type: ChannelType.GuildText,
    botChannelKey: null,
    readOnly: false,
    categoryScoped: false,
  },
  {
    name: '╠─🔍・buscar-grupo-valorant',
    aliases: ['╠-🔎buscar-grupo-valorant', 'buscar-grupo-valorant'],
    type: ChannelType.GuildText,
    botChannelKey: null,
    readOnly: false,
    categoryScoped: false,
  },
  {
    name: VALORANT_VOICE_TRIGGER_NAME,
    aliases: [VALORANT_VOICE_TRIGGER_NAME_LEGACY],
    type: ChannelType.GuildVoice,
    botChannelKey: null,
    readOnly: false,
    categoryScoped: true,
  },
  {
    name: '╚─🔊・GENERAL VALORANT',
    aliases: ['╚-🔊・GENERAL VALORANT', 'GENERAL VALORANT'],
    type: ChannelType.GuildVoice,
    botChannelKey: null,
    readOnly: false,
    categoryScoped: true,
  },
  {
    name: '╠─💬・reportes-valorant',
    aliases: [],
    type: ChannelType.GuildText,
    botChannelKey: 'valorant_reports',
    readOnly: true,
    categoryScoped: false,
  },
  {
    name: '╠─📘・premier-torneos',
    aliases: [],
    type: ChannelType.GuildText,
    botChannelKey: null,
    readOnly: true,
    categoryScoped: false,
  },
  {
    name: '╠─💬・cronicas-valorant',
    aliases: [],
    type: ChannelType.GuildForum,
    botChannelKey: 'valorant_forum',
    readOnly: true,
    categoryScoped: false,
  },
  {
    name: '╠─🤖・scouting-valorant',
    aliases: [],
    type: ChannelType.GuildText,
    botChannelKey: 'valorant_scouting',
    readOnly: true,
    categoryScoped: false,
  },
  {
    name: '╠─💬・comandos-valorant',
    aliases: [],
    type: ChannelType.GuildText,
    botChannelKey: null,
    readOnly: false,
    categoryScoped: false,
  },
] as const satisfies readonly ValorantChannelSpec[];

/** Claves `bot_channels` registradas por este servicio. */
export const VALORANT_BOT_CHANNEL_KEYS = {
  reports: 'valorant_reports',
  forum: 'valorant_forum',
  scouting: 'valorant_scouting',
  category: 'valorant_category',
} as const;

/** Nombre del foro espejo (galería de LOLSITO) que se copia al crear cronicas-valorant. */
const MIRROR_FORUM_NAME = 'cronicas-grieta';

/** Resultado de `ensureValorantCommunity` para el resumen de `/setup valorant`. */
export interface ValorantCommunityResult {
  /** ¿La categoría se creó en esta pasada? (false = existente/adoptada). */
  categoryCreated: boolean;
  /** ¿La categoría existente se sincronizó/renombró en esta pasada? */
  categorySynced: boolean;
  /** Nombres de canales creados en esta pasada. */
  channelsCreated: string[];
  /** Nombres de canales existentes sincronizados (permisos/renombre/movido). */
  channelsSynced: string[];
  /** Claves `bot_channels` registradas (`valorant_reports → <id>`…). */
  registered: string[];
  /** Avisos de permisos o fallos parciales (canal del comando). */
  warnings: string[];
}

/** Normaliza un nombre de canal para comparar (minúsculas y espacios → guiones). */
function normalizeChannelName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '-');
}

/** ¿El canal coincide con alguno de los nombres (canónico o alias)? */
function matchesAnyName(
  channel: NonThreadGuildBasedChannel,
  name: string,
  aliases: readonly string[],
): boolean {
  const normalized = normalizeChannelName(channel.name);
  return (
    normalized === normalizeChannelName(name) ||
    aliases.some((alias) => normalized === normalizeChannelName(alias))
  );
}

/** Excluye hilos (los canales fijos de guild nunca lo son). */
function isNonThreadChannel(
  channel: GuildBasedChannel,
): channel is NonThreadGuildBasedChannel {
  return !channel.isThread();
}

/**
 * Overwrites abiertos de la categoría: `@everyone` con `ViewChannel: true`
 * (subcomunidad abierta, sin bloqueo privado) y LOLSITO con gestión total.
 */
function buildOpenCategoryOverwrites(guild: Guild, botId: string | null): OverwriteData[] {
  const overwrites: OverwriteData[] = [
    {
      id: guild.roles.everyone.id,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: [],
    },
  ];
  if (botId) {
    overwrites.push({
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.MoveMembers,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.Connect,
        PermissionFlagsBits.Speak,
      ],
      deny: [],
    });
  }
  return overwrites;
}

/**
 * Overwrites de un canal de texto/foro de la subcomunidad: `@everyone` ve el
 * canal (y escribe si no es solo lectura); LOLSITO conserva la escritura y la
 * gestión (en foros, además, creación y moderación de hilos).
 */
function buildOpenTextOverwrites(
  guild: Guild,
  botId: string | null,
  readOnly: boolean,
  isForum: boolean,
): OverwriteData[] {
  const overwrites: OverwriteData[] = [
    {
      id: guild.roles.everyone.id,
      allow: readOnly
        ? [PermissionFlagsBits.ViewChannel]
        : [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.EmbedLinks,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.AddReactions,
          ],
      deny: readOnly ? [PermissionFlagsBits.SendMessages] : [],
    },
  ];
  if (botId) {
    const botAllow = [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.AttachFiles,
      PermissionFlagsBits.AddReactions,
      PermissionFlagsBits.ManageChannels,
    ];
    if (isForum) {
      botAllow.push(
        PermissionFlagsBits.ManageThreads,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.ManageMessages,
      );
    }
    overwrites.push({ id: botId, allow: botAllow, deny: [] });
  }
  return overwrites;
}

/** Overwrites de un canal de voz: abiertos para todos (conectar y hablar). */
function buildOpenVoiceOverwrites(guild: Guild, botId: string | null): OverwriteData[] {
  const overwrites: OverwriteData[] = [
    {
      id: guild.roles.everyone.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.Connect,
        PermissionFlagsBits.Speak,
        PermissionFlagsBits.Stream,
        PermissionFlagsBits.UseVAD,
      ],
      deny: [],
    },
  ];
  if (botId) {
    overwrites.push({
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.Connect,
        PermissionFlagsBits.Speak,
        PermissionFlagsBits.Stream,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.MoveMembers,
      ],
      deny: [],
    });
  }
  return overwrites;
}

/** Overwrites según el tipo de canal (voz vs texto/foro). */
function buildChannelOverwrites(
  guild: Guild,
  botId: string | null,
  spec: ValorantChannelSpec,
): OverwriteData[] {
  if (spec.type === ChannelType.GuildVoice) {
    return buildOpenVoiceOverwrites(guild, botId);
  }
  return buildOpenTextOverwrites(
    guild,
    botId,
    spec.readOnly,
    spec.type === ChannelType.GuildForum,
  );
}

/**
 * Foro espejo del que se copian etiquetas y ajustes al crear
 * `╠─💬・cronicas-valorant`: se prefiere `cronicas-grieta` (cualquier foro
 * cuyo nombre lo contenga sirve de respaldo).
 */
function findMirrorForumSource(
  allChannels: readonly (GuildBasedChannel | null)[],
): ForumChannel | null {
  const forums = allChannels.filter(
    (channel): channel is ForumChannel =>
      channel !== null && channel.type === ChannelType.GuildForum,
  );
  const exact = forums.find(
    (forum) => normalizeChannelName(forum.name) === normalizeChannelName(MIRROR_FORUM_NAME),
  );
  if (exact) return exact;
  return (
    forums.find((forum) => normalizeChannelName(forum.name).includes('cronicas')) ?? null
  );
}

/**
 * Crea o actualiza la categoría `🎯 · VALORANT` con permisos abiertos:
 * si existe (nombre canónico o legacy) se reemplazan sus `permissionOverwrites`
 * (quitando cualquier bloqueo privado previo) y se renombra al formato
 * canónico; si no existe, se crea abierta.
 */
async function ensureOpenCategory(
  guild: Guild,
  allChannels: readonly (GuildBasedChannel | null)[],
  botId: string | null,
  result: ValorantCommunityResult,
): Promise<CategoryChannel | null> {
  const existing = allChannels.find(
    (channel): channel is CategoryChannel =>
      channel !== null &&
      channel.type === ChannelType.GuildCategory &&
      VALORANT_CATEGORY_NAMES.some((name) => normalizeChannelName(channel.name) === normalizeChannelName(name)),
  );

  const overwrites = buildOpenCategoryOverwrites(guild, botId);

  if (existing) {
    try {
      if (existing.name !== VALORANT_CATEGORY_NAME) {
        await existing.setName(VALORANT_CATEGORY_NAME);
      }
      // `permissionOverwrites` se reemplaza por completo: cualquier bloqueo
      // privado previo (deny de ViewChannel para @everyone) desaparece.
      await existing.edit({ permissionOverwrites: [...overwrites] });
      result.categorySynced = true;
      logger.info('Categoría 🎯 · VALORANT abierta y sincronizada', {
        guildId: guild.id,
        categoryId: existing.id,
      });
    } catch (error) {
      logger.warn('No se pudo abrir/sincronizar la categoría 🎯 · VALORANT', {
        guildId: guild.id,
        categoryId: existing.id,
        error,
      });
      result.warnings.push(
        '⚠️ No pude abrir/sincronizar los permisos de la categoría **🎯 · VALORANT**.',
      );
    }
    return existing;
  }

  try {
    const created = await guild.channels.create({
      name: VALORANT_CATEGORY_NAME,
      type: ChannelType.GuildCategory,
      permissionOverwrites: [...overwrites],
    });
    result.categoryCreated = true;
    logger.info('Categoría 🎯 · VALORANT creada (abierta)', {
      guildId: guild.id,
      categoryId: created.id,
    });
    return created;
  } catch (error) {
    logger.warn('No se pudo crear la categoría 🎯 · VALORANT', { guildId: guild.id, error });
    result.warnings.push(
      '⚠️ No pude crear la categoría **🎯 · VALORANT** (revisa *Gestionar canales*).',
    );
    return null;
  }
}

/** Crea el canal según su tipo; el foro se espeja de `cronicas-grieta`. */
async function createCommunityChannel(
  guild: Guild,
  spec: ValorantChannelSpec,
  category: CategoryChannel,
  overwrites: readonly OverwriteData[],
  allChannels: readonly (GuildBasedChannel | null)[],
): Promise<NonThreadGuildBasedChannel> {
  if (spec.type !== ChannelType.GuildForum) {
    return guild.channels.create({
      name: spec.name,
      type: spec.type,
      parent: category.id,
      permissionOverwrites: [...overwrites],
    });
  }

  // Foro: espejo de cronicas-grieta (etiquetas, emoji, orden, archivado…).
  const source = findMirrorForumSource(allChannels);
  const mirror = source
    ? {
        availableTags: source.availableTags.map((tag) => ({
          name: tag.name,
          emoji: tag.emoji,
        })),
        ...(source.defaultReactionEmoji
          ? { defaultReactionEmoji: source.defaultReactionEmoji }
          : {}),
        ...(source.defaultSortOrder ? { defaultSortOrder: source.defaultSortOrder } : {}),
        ...(source.defaultAutoArchiveDuration
          ? { defaultAutoArchiveDuration: source.defaultAutoArchiveDuration }
          : {}),
        ...(source.rateLimitPerUser ? { rateLimitPerUser: source.rateLimitPerUser } : {}),
        ...(source.topic ? { topic: source.topic } : {}),
        defaultForumLayout: source.defaultForumLayout,
      }
    : {};

  if (!source) {
    logger.info('No encontré cronicas-grieta como espejo; el foro se crea sin etiquetas', {
      guildId: guild.id,
    });
  }

  return guild.channels.create({
    name: spec.name,
    type: ChannelType.GuildForum,
    parent: category.id,
    permissionOverwrites: [...overwrites],
    ...mirror,
  });
}

/**
 * Asegura un canal de la subcomunidad: lo busca por nombre canónico o alias
 * (dentro de la categoría y, si no es `categoryScoped`, en todo el guild), lo
 * renombra/mueve/sincroniza o lo crea. Registra su ID en `bot_channels` si la
 * spec lleva clave. Nunca lanza.
 */
async function ensureCommunityChannel(
  guild: Guild,
  spec: ValorantChannelSpec,
  category: CategoryChannel,
  botId: string | null,
  allChannels: readonly (GuildBasedChannel | null)[],
  database: BotDatabase,
  result: ValorantCommunityResult,
): Promise<void> {
  const nonThreadChannels = allChannels.filter(
    (channel): channel is NonThreadGuildBasedChannel =>
      channel !== null && isNonThreadChannel(channel),
  );
  const inCategory = nonThreadChannels.filter((channel) => channel.parentId === category.id);
  const matches = (channel: NonThreadGuildBasedChannel): boolean =>
    channel.type === spec.type && matchesAnyName(channel, spec.name, spec.aliases);
  let found: NonThreadGuildBasedChannel | undefined =
    inCategory.find(matches) ??
    (spec.categoryScoped ? undefined : nonThreadChannels.find(matches));

  const overwrites = buildChannelOverwrites(guild, botId, spec);

  if (found) {
    try {
      if (found.parentId !== category.id) await found.setParent(category.id);
      if (found.name !== spec.name) await found.setName(spec.name);
      await found.edit({ permissionOverwrites: [...overwrites] });
      result.channelsSynced.push(spec.name);
    } catch (error) {
      logger.warn('No se pudo sincronizar un canal de la subcomunidad VALORANT', {
        channel: spec.name,
        error,
      });
      result.warnings.push(`⚠️ No pude sincronizar el canal **${spec.name}**.`);
      return;
    }
  } else {
    try {
      found = await createCommunityChannel(guild, spec, category, overwrites, allChannels);
      result.channelsCreated.push(spec.name);
      logger.info('Canal de la subcomunidad VALORANT creado', {
        guildId: guild.id,
        channel: spec.name,
        channelId: found.id,
      });
    } catch (error) {
      logger.warn('No se pudo crear un canal de la subcomunidad VALORANT', {
        channel: spec.name,
        error,
      });
      result.warnings.push(
        `⚠️ No pude crear el canal **${spec.name}** (revisa *Gestionar canales*).`,
      );
      return;
    }
  }

  // Registro del ID en bot_channels (poller/reportes lo resuelven desde aquí).
  if (spec.botChannelKey) {
    try {
      await database.setBotChannel(spec.botChannelKey, guild.id, found.id, spec.readOnly);
      result.registered.push(`\`${spec.botChannelKey}\` → <#${found.id}>`);
    } catch (error) {
      logger.warn('No se pudo registrar el canal VALORANT en bot_channels', {
        featureKey: spec.botChannelKey,
        channelId: found.id,
        error,
      });
      result.warnings.push(
        `⚠️ El canal **${spec.name}** quedó creado pero no pude guardarlo en \`bot_channels\`.`,
      );
    }
  }
}

/**
 * Aprovisionamiento idempotente de la subcomunidad abierta `🎯 · VALORANT`:
 * categoría abierta → canales existentes conservados (renombrados al formato
 * de prefijos) → canales faltantes creados → IDs guardados en `bot_channels`.
 * Nunca lanza: cada fallo parcial queda como aviso en el resultado.
 */
export async function ensureValorantCommunity(
  guild: Guild,
  database: BotDatabase,
): Promise<ValorantCommunityResult> {
  const result: ValorantCommunityResult = {
    categoryCreated: false,
    categorySynced: false,
    channelsCreated: [],
    channelsSynced: [],
    registered: [],
    warnings: [],
  };

  try {
    // 1) Canales: una sola pasada REST si la caché está vacía.
    let allChannels: (GuildBasedChannel | null)[] = [...guild.channels.cache.values()];
    if (allChannels.length === 0) {
      const fetched = await guild.channels.fetch().catch(() => null);
      if (fetched) allChannels = [...fetched.values()];
    }

    const botId = guild.members.me?.id ?? null;

    // 2) Categoría abierta (canónica o legacy; se desbloquea y renombra).
    const category = await ensureOpenCategory(guild, allChannels, botId, result);
    if (!category) return result;

    // 3) Registra la categoría para trazabilidad (no la pisan overrides).
    try {
      await database.setBotChannel(
        VALORANT_BOT_CHANNEL_KEYS.category,
        guild.id,
        category.id,
        true,
      );
    } catch (error) {
      logger.warn('No se pudo registrar la categoría VALORANT en bot_channels', {
        categoryId: category.id,
        error,
      });
    }

    // 4) Canales: existentes conservados + faltantes creados (idempotente).
    for (const spec of VALORANT_COMMUNITY_CHANNELS) {
      await ensureCommunityChannel(
        guild,
        spec,
        category,
        botId,
        allChannels,
        database,
        result,
      );
    }
  } catch (error) {
    logger.warn('Falló el aprovisionamiento de la subcomunidad VALORANT', {
      guildId: guild.id,
      error,
    });
    result.warnings.push(
      '⚠️ Falló el aprovisionamiento de la subcomunidad VALORANT (revisa los logs).',
    );
  }

  return result;
}
