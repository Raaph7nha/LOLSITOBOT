import {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { ScheduledJob } from '../types/app.js';
import { executeScheduledJob } from '../workers/schedulerWorker.js';
import { formatBogotaDateTime, weekdayNameEs } from '../utils/time.js';

/**
 * `/agenda-bot` (solo admins): control del scheduler persistente.
 * - `listar`: jobs programados, canal, estado y última ejecución.
 * - `toggle`: activa/desactiva un job (persistido en Neon).
 * - `probar`: ejecuta un job inmediatamente sin marcar su última ejecución.
 */
export const data = new SlashCommandBuilder()
  .setName('agenda-bot')
  .setDescription('(Admin) Administra los trabajos programados del bot (scheduler persistente)')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addSubcommand((sub) => sub.setName('listar').setDescription('Lista los jobs programados'))
  .addSubcommand((sub) =>
    sub
      .setName('toggle')
      .setDescription('Activa o desactiva un job')
      .addStringOption((option) =>
        option
          .setName('job')
          .setDescription('Job a modificar')
          .setRequired(true)
          .addChoices(
            { name: 'weekly_report — reporte semanal', value: 'weekly_report' },
            { name: 'skins — resumen de ofertas', value: 'skins' },
            { name: 'clash — recordatorios de clash', value: 'clash' },
          ),
      )
      .addBooleanOption((option) =>
        option.setName('activar').setDescription('true = activar, false = desactivar').setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('probar')
      .setDescription('Ejecuta un job ahora mismo (sin afectar su programación)')
      .addStringOption((option) =>
        option
          .setName('job')
          .setDescription('Job a ejecutar')
          .setRequired(true)
          .addChoices(
            { name: 'weekly_report — reporte semanal', value: 'weekly_report' },
            { name: 'skins — resumen de ofertas', value: 'skins' },
            { name: 'clash — recordatorios de clash', value: 'clash' },
          ),
      ),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  if (!interaction.guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({ content: 'Este comando es exclusivo de administradores.', flags: MessageFlags.Ephemeral });
    return;
  }

  const sub = interaction.options.getSubcommand();
  if (sub === 'listar') await listJobs(interaction, context);
  else if (sub === 'toggle') await toggleJob(interaction, context);
  else await runJobNow(interaction, context);
}

function describeSchedule(job: ScheduledJob): string {
  if (job.scheduleKind === 'weekly' && job.dayOfWeek !== null) {
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${weekdayNameEs(job.dayOfWeek)} ${pad(job.hour)}:${pad(job.minute)} (America/Bogota)`;
  }
  return `cada ${job.intervalMinutes ?? 15} min`;
}

async function listJobs(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const jobs = await context.database.listScheduledJobs();

  if (jobs.length === 0) {
    await interaction.editReply({ content: 'No hay jobs programados (¿el bot arrancó sin siembra de agenda?).' });
    return;
  }

  const lines = jobs.map((job) => {
    const lastRun = job.lastRunAt ? formatBogotaDateTime(Date.parse(job.lastRunAt)) : 'nunca';
    return [
      `**${job.jobKey}** ${job.enabled ? '✅' : '⛔'}`,
      `└ ${job.name} · tipo \`${job.jobType}\``,
      `└ programación: ${describeSchedule(job)}`,
      `└ canal: <#${job.channelId}> · última ejecución: ${lastRun}`,
    ].join('\n');
  });

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle('🗓️ Agenda del bot (scheduled_jobs · Neon)')
    .setDescription(lines.join('\n\n'))
    .setFooter({ text: 'Deduplicación persistente: last_run_at vive en la BD' })
    .setTimestamp(new Date());

  await interaction.editReply({ embeds: [embed] });
}

async function toggleJob(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const jobKey = interaction.options.getString('job', true);
  const activar = interaction.options.getBoolean('activar', true);

  const updated = await context.database.setScheduledJobEnabled(jobKey, activar);
  if (!updated) {
    await interaction.editReply({ content: `❌ No existe el job \`${jobKey}\`.` });
    return;
  }
  await interaction.editReply({
    content: `${activar ? '✅' : '⛔'} Job \`${jobKey}\` ${activar ? 'activado' : 'desactivado'}.`,
  });
}

async function runJobNow(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const jobKey = interaction.options.getString('job', true);

  const job = await context.database.getScheduledJob(jobKey);
  if (!job) {
    await interaction.editReply({ content: `❌ No existe el job \`${jobKey}\`.` });
    return;
  }

  try {
    await executeScheduledJob(context, job);
    const target =
      job.jobType === 'clash'
        ? 'los canales de los avisos de Clash'
        : `<#${job.channelId}>`;
    await interaction.editReply({
      content: `✅ Job \`${jobKey}\` ejecutado a mano; revisa ${target}. (No se modificó su programación.)`,
    });
  } catch (error) {
    await interaction.editReply({
      content: `❌ El job \`${jobKey}\` falló al ejecutarse. Revisa los logs del bot.`,
    });
  }
}

export const command: SlashCommand = { data, execute };
