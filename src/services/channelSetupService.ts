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
  type MessageActionRowComponentBuilder,
  type TextChannel,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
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
    key: 'rank_alerts',
    defaultName: '📈 • alertas-rango',
    isReadOnly: true,
    description: 'Rachas, tilt y cambios de rango',
  },
  {
    key: 'events_hub',
    defaultName: '🎪 • hub-eventos',
    isReadOnly: true,
    description: 'Clash, ofertas de skins y torneos',
  },
  {
    key: 'voice_category',
    defaultName: '🔊 • categoria-lol',
    isReadOnly: true,
    description: 'Categoría de canales de voz (teams y torneos)',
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
