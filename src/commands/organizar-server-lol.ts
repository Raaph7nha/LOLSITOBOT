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
  type NonThreadGuildBasedChannel,
} from 'discord.js';
import { COLORS, FIXED_LOL_CHANNEL_IDS } from '../config/constants.js';
import {
  createFeatureChannel,
  findMainLolCategory,
  getBotChannelFeature,
} from '../services/channelSetupService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { truncate } from '../utils/format.js';

const COMMANDS_CHANNEL_NAME = '🤖 • comandos-bot';
const REPORTS_CHANNEL_NAME = '📊 • reportes-partidas';

/**
 * `/organizar-server-lol` (solo admins): organización del servidor para LoL.
 * Primero muestra una vista previa exacta de los cambios con botones
 * `✅ Confirmar limpieza LoL` / `❌ Cancelar`; al confirmar:
 * - Elimina categorías VALORANT/GENSHIN junto con sus canales hijos (nunca toca
 *   los IDs fijos 1557880079407906909 / 1557904479213461615 / 1557879624677990411).
 * - Crea `🤖 • comandos-bot` (escritura abierta) y `📊 • reportes-partidas`
 *   (solo lectura para miembros) si faltan; este último se guarda en
 *   `bot_channels` como `match_reports`.
 */
export const data = new SlashCommandBuilder()
  .setName('organizar-server-lol')
  .setDescription('(Admin) Vista previa y limpieza: quita categorías VALORANT/GENSHIN y crea canales LoL')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({ content: 'Este comando es exclusivo de administradores.', flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const plan = await buildOrganizePlan(context, guild);

  await interaction.editReply({
    embeds: [buildPreviewEmbed(plan)],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId('org_lol:confirm')
          .setLabel('Confirmar limpieza LoL')
          .setEmoji('✅')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId('org_lol:cancel')
          .setLabel('Cancelar')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
  });
}

// ── Plan (vista previa y ejecución comparten el mismo cálculo) ──────────────

interface DoomedCategory {
  id: string;
  name: string;
  children: string[];
}

interface OrganizePlan {
  doomed: DoomedCategory[];
  createCommandsChannel: boolean;
  createReportsChannel: boolean;
  reportsAlreadyConfigured: boolean;
}

async function buildOrganizePlan(context: BotContext, guild: Guild): Promise<OrganizePlan> {
  const channels =
    (await guild.channels.fetch().catch(() => null)) ?? guild.channels.cache;
  const all = [...channels.values()].filter(
    (channel): channel is NonThreadGuildBasedChannel => channel !== null,
  );

  const protectedIds = new Set<string>(Object.values(FIXED_LOL_CHANNEL_IDS));
  const doomed: DoomedCategory[] = all
    .filter(
      (channel) =>
        channel.type === ChannelType.GuildCategory &&
        !protectedIds.has(channel.id) &&
        /valorant|genshin/i.test(channel.name),
    )
    .map((category) => ({
      id: category.id,
      name: category.name,
      children: all
        .filter((channel) => channel.parentId === category.id)
        .map((channel) => `#${channel.name}`),
    }));

  const reportsConfig = await context.database
    .getBotChannel('match_reports')
    .catch(() => null);
  const reportsAlreadyConfigured = reportsConfig !== null;
  const createReportsChannel =
    !reportsAlreadyConfigured &&
    !all.some((channel) => channel.type === ChannelType.GuildText && channel.name === REPORTS_CHANNEL_NAME);
  const createCommandsChannel = !all.some(
    (channel) => channel.type === ChannelType.GuildText && channel.name === COMMANDS_CHANNEL_NAME,
  );

  return { doomed, createCommandsChannel, createReportsChannel, reportsAlreadyConfigured };
}

function buildPreviewEmbed(plan: OrganizePlan): EmbedBuilder {
  const lines: string[] = [];

  lines.push(`🗑️ **Se eliminarán (${plan.doomed.length}):**`);
  if (plan.doomed.length === 0) {
    lines.push('_Ninguna categoría VALORANT/GENSHIN encontrada._');
  } else {
    for (const category of plan.doomed) {
      const children =
        category.children.length > 0
          ? category.children.slice(0, 8).join(', ') + (category.children.length > 8 ? '…' : '')
          : 'sin canales hijos';
      lines.push(`• **${category.name}** → ${children}`);
    }
  }

  lines.push('');
  lines.push('🛡️ **Protegidos (nunca se tocan):**');
  lines.push(
    `• <#${FIXED_LOL_CHANNEL_IDS.rankAlerts}> · <#${FIXED_LOL_CHANNEL_IDS.eventsHub}> · <#${FIXED_LOL_CHANNEL_IDS.voiceCategory}>`,
  );

  lines.push('');
  lines.push('🏗️ **Canales LoL:**');
  lines.push(
    plan.createCommandsChannel
      ? `• ${COMMANDS_CHANNEL_NAME} → **se creará** (escritura abierta)`
      : `• ${COMMANDS_CHANNEL_NAME} → ya existe`,
  );
  lines.push(
    plan.createReportsChannel
      ? `• ${REPORTS_CHANNEL_NAME} → **se creará** (solo lectura para miembros) y se guardará en \`bot_channels\` como \`match_reports\``
      : plan.reportsAlreadyConfigured
        ? `• ${REPORTS_CHANNEL_NAME} → ya configurado en \`bot_channels\``
        : `• ${REPORTS_CHANNEL_NAME} → ya existe`,
  );

  return new EmbedBuilder()
    .setColor(COLORS.tilt)
    .setTitle('🧹 Organizar servidor LoL — vista previa')
    .setDescription(lines.join('\n'))
    .setFooter({ text: 'Confirma para ejecutar la limpieza; los IDs fijos están protegidos' })
    .setTimestamp(new Date());
}

// ── Botones de confirmación ─────────────────────────────────────────────────

export async function handleOrganizarButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const action = interaction.customId.split(':')[1];

  if (action === 'cancel') {
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.neutral)
          .setDescription('❌ Limpieza cancelada. No se tocó nada.')
          .setTimestamp(new Date()),
      ],
      components: [],
    });
    return;
  }
  if (action !== 'confirm') {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({ content: '⛔ Solo los administradores pueden confirmar la limpieza.', flags: MessageFlags.Ephemeral });
    return;
  }

  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const plan = await buildOrganizePlan(context, guild);
  const deletedCategories: string[] = [];
  const deletedChannels: string[] = [];

  // 1) Elimina categorías VALORANT/GENSHIN con sus hijos (IDs fijos protegidos).
  const protectedIds = new Set<string>(Object.values(FIXED_LOL_CHANNEL_IDS));
  const channels = (await guild.channels.fetch().catch(() => null)) ?? guild.channels.cache;
  const liveChannels = [...channels.values()].filter(
    (channel): channel is NonThreadGuildBasedChannel => channel !== null,
  );
  for (const category of plan.doomed) {
    if (protectedIds.has(category.id)) continue;
    const children = liveChannels.filter((channel) => channel.parentId === category.id);
    for (const child of children) {
      await child.delete().catch((error: unknown) =>
        logger.warn('No se pudo borrar un canal durante la limpieza', { channel: child.name, error }),
      );
      deletedChannels.push(`#${child.name}`);
    }
    const liveCategory =
      guild.channels.cache.get(category.id) ??
      (await guild.channels.fetch(category.id).catch(() => null));
    if (liveCategory && liveCategory.type === ChannelType.GuildCategory && !protectedIds.has(liveCategory.id)) {
      await liveCategory.delete().catch((error: unknown) =>
        logger.warn('No se pudo borrar la categoría durante la limpieza', { category: category.name, error }),
      );
      deletedCategories.push(category.name);
    }
  }

  // 2) Crea los canales LoL que faltan bajo la categoría principal de LoL.
  const created: string[] = [];
  if (plan.createCommandsChannel) {
    const commandsFeature = getBotChannelFeature('comandos_bot');
    if (commandsFeature) {
      const channel = await createFeatureChannel(guild, commandsFeature);
      if (channel) created.push(`${channel} (escritura abierta)`);
    }
  }
  if (plan.createReportsChannel) {
    const reportsFeature = getBotChannelFeature('match_reports');
    if (reportsFeature) {
      const channel = await createFeatureChannel(guild, reportsFeature);
      if (channel) {
        await context.database.setBotChannel('match_reports', guild.id, channel.id, true);
        created.push(`${channel} (solo lectura, guardado en \`bot_channels\`)`);
      }
    }
  }

  const summary = [
    deletedCategories.length > 0
      ? `🗑️ **Categorías eliminadas (${deletedCategories.length}):** ${deletedCategories.join(', ')}`
      : '🗑️ No había categorías VALORANT/GENSHIN que eliminar.',
    deletedChannels.length > 0
      ? `🗑️ **Canales eliminados (${deletedChannels.length}):** ${truncate(deletedChannels.join(', '), 900)}`
      : '',
    created.length > 0 ? `🏗️ **Creados:** ${created.join(' · ')}` : '🏗️ Los canales LoL ya existían.',
    '🛡️ Los IDs fijos (alertas-rango, hub de eventos y categoría de voz) no se tocaron.',
  ]
    .filter(Boolean)
    .join('\n');

  await interaction.editReply({ content: `✅ **Limpieza LoL ejecutada.**\n\n${summary}` });
}

export const command: SlashCommand = { data, execute };
