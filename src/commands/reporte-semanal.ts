import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { sendWeeklyReport } from '../services/weeklyReportService.js';

/**
 * `/reporte-semanal` (solo admins): genera el reporte semanal de los últimos
 * 7 días y lo envía al canal fijo de reportes (WEEKLY_REPORT_CHANNEL_ID).
 * El mismo reporte se envía automáticamente cada lunes 20:00 (America/Bogota)
 * mediante el job `weekly_report` del scheduler persistente.
 */
export const data = new SlashCommandBuilder()
  .setName('reporte-semanal')
  .setDescription('(Admin) Genera y envía el reporte semanal al canal de reportes')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  if (!interaction.guild) {
    await interaction.reply({
      content: 'Este comando solo puede usarse dentro de un servidor.',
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

  const channelId = context.config.weeklyReportChannelId;
  await sendWeeklyReport(context, channelId);

  await interaction.editReply({
    content: `✅ Reporte semanal enviado a <#${channelId}> (últimos 7 días, con menciones a los involucrados).`,
  });
}

export const command: SlashCommand = { data, execute };