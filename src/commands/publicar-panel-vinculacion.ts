import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type TextChannel,
} from 'discord.js';
import {
  buildPanelVinculacionButtons,
  buildPanelVinculacionEmbed,
} from '../services/panelVinculacionService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';

/**
 * `/publicar-panel-vinculacion` (solo admins): publica en el canal actual el
 * panel interactivo de vinculación estilo HeimerBot — embed con borde de color
 * y FAQ breve (límite de cuentas, cómo eliminar una y cómo forzar una
 * actualización) + fila de botones `Vincular cuenta` / `Ver cuentas` /
 * `Actualizar datos`. El canal lo elige el admin donde ejecute el comando.
 */
export const data = new SlashCommandBuilder()
  .setName('publicar-panel-vinculacion')
  .setDescription('(Admin) Publica el panel interactivo de vinculación de cuentas Riot')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

export async function execute(
  interaction: ChatInputCommandInteraction,
  _context: BotContext,
): Promise<void> {
  if (!interaction.guild) {
    await interaction.reply({
      content: 'Usa el comando dentro del servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({
      content: 'Este comando es exclusivo de administradores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // El panel se publica en el canal donde se ejecuta el comando (canal de
  // texto o de anuncios del servidor); cualquier otro tipo se rechaza.
  const canal = interaction.channel;
  const esCanalPublicable =
    canal?.type === ChannelType.GuildText || canal?.type === ChannelType.GuildAnnouncement;
  if (!canal || !esCanalPublicable) {
    await interaction.editReply({
      content:
        '❌ No puedo publicar el panel aquí. Ejecuta el comando en un canal de texto del servidor.',
    });
    return;
  }

  try {
    await (canal as TextChannel).send({
      embeds: [buildPanelVinculacionEmbed()],
      components: buildPanelVinculacionButtons(),
      // Sin menciones: el panel es público y nunca debe pinguear a nadie.
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.error('No se pudo publicar el panel de vinculación', {
      guildId: interaction.guild.id,
      channelId: canal.id,
      error,
    });
    await interaction.editReply({
      content:
        '❌ No pude publicar el panel (revisa mis permisos de *Ver canal* y *Enviar mensajes* en este canal).',
    });
    return;
  }

  logger.info('Panel de vinculación publicado', {
    guildId: interaction.guild.id,
    channelId: canal.id,
    adminId: interaction.user.id,
  });
  await interaction.editReply({
    content: `✅ Panel de vinculación publicado en ${canal}.`,
  });
}

export const command: SlashCommand = { data, execute };