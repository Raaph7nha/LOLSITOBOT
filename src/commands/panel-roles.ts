import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type TextChannel,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import { LINE_ROLE_DEFS, setManualLineRole } from '../services/roleSyncService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { LeagueRole } from '../types/app.js';

/**
 * `/panel-roles` (solo admins): publica en el canal `#roles` botones para que
 * cada miembro elija manualmente su línea main (Top / Jungla / Mid / ADC /
 * Support). La elección se guarda como rol gestionado (`Main <Línea>`).
 */
export const data = new SlashCommandBuilder()
  .setName('panel-roles')
  .setDescription('(Admin) Publica el panel de roles para elegir tu línea main en #roles')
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
        'Estos roles se sincronizan automáticamente con tu rango y maestría vía `/sync-roles`,',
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

/** Busca el canal `#roles` (nombre exacto o que contenga "roles"). */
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

/** Botones `panel_role:<linea>` del panel: asignan la línea elegida al miembro. */
export async function handlePanelRoleButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const lineKey = interaction.customId.split(':')[1] as LeagueRole | undefined;
  const member = interaction.member;
  if (!(member instanceof GuildMember)) {
    await interaction.reply({ content: 'Usa el panel dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }

  const valid = LINE_ROLE_DEFS.some((def) => def.key === lineKey);
  if (!lineKey || !valid) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  const roleName = await setManualLineRole(context, member, lineKey);
  if (!roleName) {
    await interaction.reply({
      content: '❌ No pude asignar el rol (revisa la jerarquía de roles del bot).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.reply({
    content: `✅ Ahora eres **${roleName}**. Tu línea quedó guardada como rol.`,
    flags: MessageFlags.Ephemeral,
  });
}

export const command: SlashCommand = { data, execute };
