import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  CategoryChannel,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildBasedChannel,
  type NonThreadGuildBasedChannel,
  type MessageActionRowComponentBuilder,
  type TextChannel,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotDatabase } from '../db/database.js';
import type { BotContext } from '../types/bot.js';
import { logger } from '../utils/logger.js';

/** Una función del bot que puede tener su propio canal configurable. */
export interface BotChannelFeature {
  key: string;
  defaultName: string;
  isReadOnly: boolean;
  description: string;
}

/** Registro de funciones configurables vía `bot_channels`. */
export const BOT_CHANNEL_FEATURES: readonly BotChannelFeature[] = [
  {
    key: 'welcome',
    defaultName: '👋 • bienvenida',
    isReadOnly: true,
    description: 'Bienvenida pública de nuevos miembros',
  },
  {
    key: 'scouting',
    defaultName: '🕵️ • scouting-vivo',
    isReadOnly: true,
    description: 'Alertas de scouting/stacks en vivo (¡Stack detectado! / Scouting en Vivo)',
  },
  {
    key: 'rank_alerts',
    defaultName: '📈 • alertas-rango',
    isReadOnly: true,
    description: 'Rachas, tilt y cambios de rango',
  },
  {
    key: 'events_hub',
    defaultName: '🎪 • hub-eventos',
    isReadOnly: true,
    description: 'Clash y eventos personalizados del bot',
  },
  {
    key: 'voice_category',
    defaultName: '🔊 • categoria-lol',
    isReadOnly: true,
    description: 'Categoría de canales de voz (lobbies de /buscar-team)',
  },
  {
    key: 'match_reports',
    defaultName: '📊 • reportes-partidas',
    isReadOnly: true,
    description: 'Reportes post-partida y partidas en vivo',
  },
  {
    key: 'comandos_bot',
    defaultName: '🤖 • comandos-bot',
    isReadOnly: false,
    description: 'Comandos y actividad del bot (escritura abierta)',
  },
];

export function getBotChannelFeature(featureKey: string): BotChannelFeature | null {
  return BOT_CHANNEL_FEATURES.find((feature) => feature.key === featureKey) ?? null;
}

// ── Canal de bienvenida (feature_key `welcome`) ─────────────────────────────

/** Feature key del canal de bienvenida en `bot_channels`. */
export const WELCOME_FEATURE_KEY = 'welcome';
/** Nombre del canal que se crea si no existe ninguno. */
const WELCOME_CHANNEL_NAME = '👋 • bienvenida';
/** Nombre de un canal preexistente que se adopta como canal de bienvenida. */
const WELCOME_ADOPT_CHANNEL_NAME = 'bienvenida';
/** Categoría donde se crea el canal (opcional: sin ella si no existe). */
const WELCOME_CATEGORY_NAME = 'CENTRO DE BIENVENIDA';

/**
 * Canal de bienvenida idempotente (`bot_channels` -> `welcome`), pensado para
 * ejecutarse al iniciar el bot y antes de cada bienvenida:
 *
 * 1. Si `welcome` ya tiene entrada y el canal sigue existiendo en Discord, se
 *    reutiliza tal cual (nunca se tocan los canales fijos: rank_alerts /
 *    events_hub / voice_category).
 * 2. Si no, se busca un canal de texto preexistente llamado `bienvenida` y se
 *    registra en `bot_channels`.
 * 3. Si tampoco existe, se crea `👋 • bienvenida` dentro de la categoría
 *    `CENTRO DE BIENVENIDA` (o sin categoría si no existe) — en solo lectura
 *    para `@everyone` (ve el canal pero no escribe) y con ViewChannel +
 *    SendMessages + EmbedLinks para el bot — y se guarda su id.
 *
 * Nunca lanza: ante cualquier fallo (BD, permisos, gateway) loguea WARN y
 * devuelve null para que el llamador decida el fallback.
 */
export async function ensureWelcomeChannel(
  guild: Guild,
  database: BotDatabase,
): Promise<TextChannel | null> {
  try {
    // 1) Entrada viva en bot_channels.
    const configured = await database.getBotChannel(WELCOME_FEATURE_KEY).catch(() => null);
    if (configured) {
      const cached = guild.channels.cache.get(configured.channelId);
      let channel =
        cached && cached.type === ChannelType.GuildText
          ? cached
          : await guild.channels
              .fetch(configured.channelId)
              .then((fetched) =>
                fetched && fetched.type === ChannelType.GuildText ? fetched : null,
              )
              .catch(() => null);
      if (channel) return channel;
      logger.warn(
        'La entrada `welcome` de bot_channels apunta a un canal inexistente; se buscará o creará otro',
        { guildId: guild.id, channelId: configured.channelId },
      );
    }

    // Lista completa de canales (una sola pasada REST si la caché está vacía).
    let allChannels: GuildBasedChannel[] = [...guild.channels.cache.values()];
    if (allChannels.length === 0) {
      const fetched = await guild.channels.fetch().catch(() => null);
      if (fetched) {
        allChannels = [...fetched.values()].filter(
          (channel): channel is NonThreadGuildBasedChannel => channel !== null,
        );
      }
    }
    const norm = (value: string): string => value.trim().toLowerCase();

    // 2) Canal de texto preexistente llamado `bienvenida`: se adopta.
    const adoptable = allChannels.find(
      (channel): channel is TextChannel =>
        channel.type === ChannelType.GuildText &&
        norm(channel.name) === norm(WELCOME_ADOPT_CHANNEL_NAME),
    );
    if (adoptable) {
      await database.setBotChannel(WELCOME_FEATURE_KEY, guild.id, adoptable.id, true);
      logger.info('Canal `bienvenida` preexistente registrado como canal de bienvenida', {
        guildId: guild.id,
        channelId: adoptable.id,
      });
      return adoptable;
    }

    // 3) Creación: categoría `CENTRO DE BIENVENIDA` si existe, si no sin ella.
    const category = allChannels.find(
      (channel): channel is CategoryChannel =>
        channel.type === ChannelType.GuildCategory &&
        norm(channel.name) === norm(WELCOME_CATEGORY_NAME),
    );

    const overwrites = [
      {
        id: guild.roles.everyone.id,
        allow: [PermissionFlagsBits.ViewChannel],
        deny: [PermissionFlagsBits.SendMessages],
      },
    ];
    const me = guild.members.me;
    if (me) {
      overwrites.push({
        id: me.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ],
        deny: [],
      });
    }

    const created = await guild.channels.create({
      name: WELCOME_CHANNEL_NAME,
      type: ChannelType.GuildText,
      parent: category?.id ?? null,
      permissionOverwrites: overwrites,
    });
    await database.setBotChannel(WELCOME_FEATURE_KEY, guild.id, created.id, true);
    logger.info('Canal de bienvenida creado y registrado en bot_channels', {
      guildId: guild.id,
      channelId: created.id,
      categoryId: category?.id ?? null,
    });
    return created;
  } catch (error) {
    logger.warn('No se pudo asegurar el canal de bienvenida', { guildId: guild.id, error });
    return null;
  }
}

// ── Canal de scouting (feature_key `scouting`) ───────────────────────────────

/** Feature key del canal de scouting en `bot_channels`. */
export const SCOUTING_FEATURE_KEY = 'scouting';
/** Nombre del canal que se crea si no existe ninguno. */
const SCOUTING_CHANNEL_NAME = '🕵️ • scouting-vivo';
/** Nombres de canales preexistentes que se adoptan como canal de scouting. */
const SCOUTING_ADOPT_CHANNEL_NAMES = ['scouting-vivo', '🕵️ • scouting-vivo'];
/** Pista de nombre de la categoría de la comunidad (LIGOLEYEN). */
const SCOUTING_CATEGORY_HINT = 'ligoleyen';

/**
 * Canal dedicado de alertas de scouting/stacks (`bot_channels` -> `scouting`),
 * idempotente: se ejecuta al iniciar el bot y lo reutiliza el worker de
 * scouting en cada anuncio.
 *
 * 1. Si `scouting` ya tiene entrada y el canal sigue existiendo en Discord,
 *    se reutiliza tal cual (nunca se tocan los canales fijos).
 * 2. Si no, se busca un canal de texto preexistente llamado `scouting-vivo`
 *    (o el nombre por defecto del bot) y se registra en `bot_channels`.
 * 3. Si tampoco existe, se crea `🕵️ • scouting-vivo` en la categoría de
 *    LIGOLEYEN (si existe) con lectura para `@everyone` (sin escribir) y
 *    ViewChannel + SendMessages + EmbedLinks para el bot, y se guarda su id.
 *
 * Nunca lanza: ante cualquier fallo loguea WARN y devuelve null para que el
 * llamador omita el envío con su propio WARN (sin fallback a #chat-ligoleyen).
 */
export async function ensureScoutingChannel(
  guild: Guild,
  database: BotDatabase,
): Promise<TextChannel | null> {
  try {
    // 1) Entrada viva en bot_channels.
    const configured = await database.getBotChannel(SCOUTING_FEATURE_KEY).catch(() => null);
    if (configured) {
      const cached = guild.channels.cache.get(configured.channelId);
      const channel =
        cached && cached.type === ChannelType.GuildText
          ? cached
          : await guild.channels
              .fetch(configured.channelId)
              .then((fetched) =>
                fetched && fetched.type === ChannelType.GuildText ? fetched : null,
              )
              .catch(() => null);
      if (channel) return channel;
      logger.warn(
        'La entrada `scouting` de bot_channels apunta a un canal inexistente; se buscará o creará otro',
        { guildId: guild.id, channelId: configured.channelId },
      );
    }

    // Lista completa de canales (una sola pasada REST si la caché está vacía).
    let allChannels: GuildBasedChannel[] = [...guild.channels.cache.values()];
    if (allChannels.length === 0) {
      const fetched = await guild.channels.fetch().catch(() => null);
      if (fetched) {
        allChannels = [...fetched.values()].filter(
          (channel): channel is NonThreadGuildBasedChannel => channel !== null,
        );
      }
    }
    const norm = (value: string): string => value.trim().toLowerCase();

    // 2) Canal de texto preexistente llamado `scouting-vivo`: se adopta.
    const adoptable = allChannels.find(
      (channel): channel is TextChannel =>
        channel.type === ChannelType.GuildText &&
        SCOUTING_ADOPT_CHANNEL_NAMES.some((name) => norm(channel.name) === norm(name)),
    );
    if (adoptable) {
      await database.setBotChannel(SCOUTING_FEATURE_KEY, guild.id, adoptable.id, true);
      logger.info('Canal `scouting-vivo` preexistente registrado como canal de scouting', {
        guildId: guild.id,
        channelId: adoptable.id,
      });
      return adoptable;
    }

    // 3) Creación: categoría de LIGOLEYEN si existe; si no, sin categoría.
    const category =
      allChannels.find(
        (channel): channel is CategoryChannel =>
          channel.type === ChannelType.GuildCategory &&
          norm(channel.name).includes(SCOUTING_CATEGORY_HINT),
      ) ?? (await findMainLolCategory(guild));

    const overwrites = [
      {
        id: guild.roles.everyone.id,
        allow: [PermissionFlagsBits.ViewChannel],
        deny: [PermissionFlagsBits.SendMessages],
      },
    ];
    const me = guild.members.me;
    if (me) {
      overwrites.push({
        id: me.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ],
        deny: [],
      });
    }

    const created = await guild.channels.create({
      name: SCOUTING_CHANNEL_NAME,
      type: ChannelType.GuildText,
      parent: category?.id ?? null,
      permissionOverwrites: overwrites,
    });
    await database.setBotChannel(SCOUTING_FEATURE_KEY, guild.id, created.id, true);
    logger.info('Canal de scouting creado y registrado en bot_channels', {
      guildId: guild.id,
      channelId: created.id,
      categoryId: category?.id ?? null,
    });
    return created;
  } catch (error) {
    logger.warn('No se pudo asegurar el canal de scouting', { guildId: guild.id, error });
    return null;
  }
}

export interface ChannelSetupPrompt {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

/**
 * Helper reutilizable: respuesta efímera con los botones
 * `✨ Crear canal nuevo con permisos` / `📌 Usar canal existente` para
 * configurar el canal de una función (`bot_channels.feature_key`).
 */
export function promptChannelSetup(
  _interaction: ChatInputCommandInteraction | ButtonInteraction,
  featureKey: string,
  defaultName: string,
  isReadOnly: boolean,
  currentNote?: string,
): ChannelSetupPrompt {
  const feature = getBotChannelFeature(featureKey);
  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle(`⚙️ Configurar canal: \`${featureKey}\``)
    .setDescription(
      [
        ...(currentNote ? [currentNote, ''] : []),
        feature ? `*${feature.description}*` : 'Función del bot.',
        '',
        `Canal por defecto: **${defaultName}**`,
        isReadOnly
          ? 'Modo **solo lectura** para miembros (LOLSITO conserva la escritura).'
          : 'Modo **escritura abierta** para miembros.',
        '',
        'Elige cómo quieres configurar este canal:',
      ].join('\n'),
    )
    .setFooter({ text: 'Se guarda en bot_channels (Neon) y sobrevive a reinicios' });

  const components: ActionRowBuilder<ButtonBuilder>[] = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`chan:new:${featureKey}`)
        .setLabel('Crear canal nuevo con permisos')
        .setEmoji('✨')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`chan:pick:${featureKey}`)
        .setLabel('Usar canal existente')
        .setEmoji('📌')
        .setStyle(ButtonStyle.Primary),
    ),
  ];

  return { embeds: [embed], components };
}

/**
 * Categoría principal de LoL: la primera categoría cuyo nombre contenga "LOL";
 * si no hay ninguna con ese nombre, la primera categoría disponible (o null).
 */
export async function findMainLolCategory(guild: Guild): Promise<CategoryChannel | null> {
  let categories = [...guild.channels.cache.values()].filter(
    (channel): channel is CategoryChannel =>
      channel !== null && channel.type === ChannelType.GuildCategory,
  );
  if (categories.length === 0) {
    const channels = await guild.channels.fetch().catch(() => null);
    if (channels) {
      categories = [...channels.values()].filter(
        (channel): channel is CategoryChannel =>
          channel !== null && channel.type === ChannelType.GuildCategory,
      );
    }
  }
  return categories.find((category) => /lol/i.test(category.name)) ?? categories[0] ?? null;
}

/**
 * Crea un canal de texto para la función con permisos limpios:
 * - `@everyone`: ve el canal; si `isReadOnly`, no puede escribir.
 * - El bot (LOLSITO): ViewChannel, SendMessages, EmbedLinks y MentionEveryone.
 */
export async function createFeatureChannel(
  guild: Guild,
  feature: BotChannelFeature,
): Promise<TextChannel | null> {
  const category = await findMainLolCategory(guild);
  const overwrites = [
    {
      id: guild.roles.everyone.id,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: feature.isReadOnly ? [PermissionFlagsBits.SendMessages] : [],
    },
  ];
  const me = guild.members.me;
  if (me) {
    overwrites.push({
      id: me.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.MentionEveryone,
      ],
      deny: [],
    });
  }

  try {
    return await guild.channels.create({
      name: feature.defaultName,
      type: ChannelType.GuildText,
      parent: category?.id ?? null,
      permissionOverwrites: overwrites,
    });
  } catch (error) {
    logger.warn('No se pudo crear el canal de la función', {
      featureKey: feature.key,
      error,
    });
    return null;
  }
}

function isAdminInteraction(
  interaction: ButtonInteraction | ChannelSelectMenuInteraction,
): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
}

/** Botones `chan:new:<key>` (✨) y `chan:pick:<key>` (📌) del setup de canales. */
export async function handleChannelSetupButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const [, action, featureKey] = interaction.customId.split(':');
  const feature = getBotChannelFeature(featureKey ?? '');
  if (!feature || (action !== 'new' && action !== 'pick')) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isAdminInteraction(interaction)) {
    await interaction.reply({
      content: '⛔ Solo los administradores pueden configurar los canales del bot.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'pick') {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.info)
          .setDescription(
            `📌 Elige el canal de texto que usará \`${feature.key}\` (${feature.description}):`,
          ),
      ],
      components: [
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId(`chan_select:${feature.key}`)
            .setChannelTypes(ChannelType.GuildText)
            .setPlaceholder('Selecciona un canal de texto…')
            .setMinValues(1)
            .setMaxValues(1),
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guild = interaction.guild;
  if (!guild) {
    await interaction.editReply({ content: 'Esto solo puede usarse dentro de un servidor.' });
    return;
  }

  const channel = await createFeatureChannel(guild, feature);
  if (!channel) {
    await interaction.editReply({
      content:
        '❌ No pude crear el canal (revisa mis permisos de *Gestionar canales* y la categoría de LoL).',
    });
    return;
  }

  await context.database.setBotChannel(feature.key, guild.id, channel.id, feature.isReadOnly);
  await interaction.editReply({
    content: `✅ Canal ${channel} creado en la categoría principal de LoL y guardado en \`bot_channels\` (\`${feature.key}\`).`,
  });
}

/** Select `chan_select:<key>`: guarda el canal de texto elegido en `bot_channels`. */
export async function handleChannelSetupSelect(
  interaction: ChannelSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  const featureKey = interaction.customId.split(':')[1] ?? '';
  const feature = getBotChannelFeature(featureKey);
  if (!feature) {
    await interaction.reply({ content: 'Función no reconocida.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isAdminInteraction(interaction)) {
    await interaction.reply({
      content: '⛔ Solo los administradores pueden configurar los canales del bot.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const guild = interaction.guild;
  const channelId = interaction.values[0] ?? null;
  if (!guild || !channelId) {
    await interaction.reply({ content: 'No recibí ningún canal.', flags: MessageFlags.Ephemeral });
    return;
  }

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    await interaction.reply({
      content: '❌ Ese canal no es un canal de texto válido. Inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await context.database.setBotChannel(feature.key, guild.id, channel.id, feature.isReadOnly);
  await interaction.update({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.win)
        .setDescription(`✅ Canal ${channel} guardado para \`${feature.key}\` en \`bot_channels\`.`),
    ],
    components: [],
  });
}
