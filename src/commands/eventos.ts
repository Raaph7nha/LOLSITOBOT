import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageActionRowComponentBuilder,
  type ModalActionRowComponentBuilder,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { ScheduledJob, ScheduledJobSchedule } from '../types/app.js';
import { escapeMarkdown } from '../utils/text.js';
import { formatBogotaDateTime, weekdayNameEs } from '../utils/time.js';
import { logger } from '../utils/logger.js';
import { truncate as truncateText } from '../utils/format.js';

/**
 * `/eventos` (solo admins): panel único de eventos programados. Reemplaza al
 * antiguo `/agenda-bot`. Muestra los jobs de `scheduled_jobs` (Neon) con un
 * menú de selección y acciones interactivas:
 * - ✏️ Editar: modal para actualizar canal, horario/cron o enabled.
 * - ⏯️ Activar/Pausar: alterna `enabled` y refresca el panel.
 * - 🗑️ Eliminar: confirmación rápida y borrado del registro.
 */
export const data = new SlashCommandBuilder()
  .setName('eventos')
  .setDescription('(Admin) Panel de eventos programados del bot (scheduled_jobs)')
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
  if (!isAdmin(interaction)) {
    await interaction.reply({
      content: '⛔ Este comando es exclusivo de administradores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const jobs = await context.database.listScheduledJobs();
  if (jobs.length === 0) {
    await interaction.editReply({
      content: 'No hay eventos programados en `scheduled_jobs`.',
    });
    return;
  }

  await interaction.editReply(buildPanel(jobs));
}

// ── Panel ───────────────────────────────────────────────────────────────────

export function describeSchedule(job: ScheduledJob): string {
  if (job.scheduleKind === 'weekly' && job.dayOfWeek !== null) {
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${weekdayNameEs(job.dayOfWeek)} ${pad(job.hour)}:${pad(job.minute)} (America/Bogota)`;
  }
  return `cada ${job.intervalMinutes ?? 15} min`;
}

function scheduleToInputValue(job: ScheduledJob): string {
  if (job.scheduleKind === 'weekly' && job.dayOfWeek !== null) {
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${weekdayNameEs(job.dayOfWeek)} ${pad(job.hour)}:${pad(job.minute)}`;
  }
  return `cada ${job.intervalMinutes ?? 15} min`;
}

function buildPanel(jobs: readonly ScheduledJob[]): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const lines = jobs.map((job) =>
    [
      `**${job.jobKey}** ${job.enabled ? '✅ activo' : '⏸️ pausado'}`,
      `└ ${escapeMarkdown(job.name)} · tipo \`${job.jobType}\``,
      `└ programación: ${describeSchedule(job)}`,
      `└ canal: <#${job.channelId}>`,
      `└ última ejecución: ${job.lastRunAt ? formatBogotaDateTime(Date.parse(job.lastRunAt)) : 'nunca'}`,
    ].join('\n'),
  );

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle('🗓️ Eventos programados (scheduled_jobs · Neon)')
    .setDescription(lines.join('\n\n'))
    .setFooter({
      text: 'Elige un evento en el menú para editarlo, pausarlo o eliminarlo',
    })
    .setTimestamp(new Date());

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('eventos_select')
        .setPlaceholder('Selecciona un evento…')
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(
          jobs.map((job) => ({
            label: truncateText(`${job.jobKey} — ${job.name}`, 100),
            value: truncateText(job.jobKey, 100),
          })),
        ),
    ),
  ];

  return { embeds: [embed], components };
}

function buildJobDetail(job: ScheduledJob): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const embed = new EmbedBuilder()
    .setColor(job.enabled ? COLORS.win : COLORS.neutral)
    .setTitle(`🗓️ ${job.jobKey} — ${job.name}`)
    .setDescription(
      [
        `Tipo: \`${job.jobType}\``,
        `Programación: **${describeSchedule(job)}**`,
        `Canal: <#${job.channelId}>`,
        `Estado: ${job.enabled ? '✅ activo' : '⏸️ pausado'}`,
        `Última ejecución: ${job.lastRunAt ? formatBogotaDateTime(Date.parse(job.lastRunAt)) : 'nunca'}`,
      ].join('\n'),
    )
    .setFooter({ text: 'Elige una acción' })
    .setTimestamp(new Date());

  const components: ActionRowBuilder<ButtonBuilder>[] = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`eventos_edit:${job.jobKey}`)
        .setLabel('Editar')
        .setEmoji('✏️')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`eventos_toggle:${job.jobKey}`)
        .setLabel(job.enabled ? 'Pausar' : 'Activar')
        .setEmoji('⏯️')
        .setStyle(job.enabled ? ButtonStyle.Secondary : ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`eventos_delete:${job.jobKey}`)
        .setLabel('Eliminar')
        .setEmoji('🗑️')
        .setStyle(ButtonStyle.Danger),
    ),
  ];

  return { embeds: [embed], components };
}

// ── Select: elegir evento ───────────────────────────────────────────────────

export async function handleEventosSelect(
  interaction: StringSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  if (!isAdmin(interaction)) {
    await interaction.reply({ content: '⛔ Solo administradores.', flags: MessageFlags.Ephemeral });
    return;
  }

  const jobKey = interaction.values[0];
  if (!jobKey) {
    await interaction.reply({ content: 'No recibí ningún evento.', flags: MessageFlags.Ephemeral });
    return;
  }

  const job = await context.database.getScheduledJob(jobKey);
  if (!job) {
    const jobs = await context.database.listScheduledJobs();
    await interaction.update(
      jobs.length > 0
        ? buildPanel(jobs)
        : { content: 'Ese evento ya no existe.', embeds: [], components: [] },
    );
    return;
  }

  await interaction.update(buildJobDetail(job));
}

// ── Botones: editar / pausar / eliminar ─────────────────────────────────────

export async function handleEventosButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  if (!isAdmin(interaction)) {
    await interaction.reply({ content: '⛔ Solo administradores.', flags: MessageFlags.Ephemeral });
    return;
  }

  const [prefix, action, jobKey] = interaction.customId.split(':');
  if (prefix !== 'eventos' || !jobKey) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (action === 'edit') {
    await openEditModal(interaction, jobKey, context);
    return;
  }

  const job = await context.database.getScheduledJob(jobKey);
  if (!job) {
    await refreshPanelOrNotice(interaction, context, 'Ese evento ya no existe.');
    return;
  }

  if (action === 'toggle') {
    await context.database.setScheduledJobEnabled(jobKey, !job.enabled);
    await interaction.update(buildPanel(await context.database.listScheduledJobs()));
    await interaction.followUp({
      content: `⏯️ Evento \`${jobKey}\` ${job.enabled ? 'pausado' : 'activado'}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'delete') {
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.tilt)
          .setTitle('🗑️ ¿Eliminar este evento?')
          .setDescription(
            `Se borrará el registro \`${jobKey}\` de \`scheduled_jobs\` (Neon). Esta acción no se puede deshacer.`,
          )
          .setTimestamp(new Date()),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`eventos_delconfirm:${jobKey}`)
            .setLabel('Sí, eliminar')
            .setEmoji('🗑️')
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId('eventos_delcancel')
            .setLabel('Cancelar')
            .setEmoji('❌')
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
    });
    return;
  }

  if (action === 'delconfirm') {
    const deleted = await context.database.deleteScheduledJob(jobKey);
    await refreshPanelOrNotice(
      interaction,
      context,
      deleted ? `🗑️ Evento \`${jobKey}\` eliminado.` : 'Ese evento ya no existía.',
    );
    return;
  }

  if (action === 'delcancel') {
    await refreshPanelOrNotice(interaction, context, '❌ Eliminación cancelada.');
    return;
  }

  await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
}

async function refreshPanelOrNotice(
  interaction: ButtonInteraction,
  context: BotContext,
  notice: string,
): Promise<void> {
  const jobs = await context.database.listScheduledJobs();
  if (jobs.length === 0) {
    await interaction.update({ content: notice, embeds: [], components: [] });
    return;
  }
  await interaction.update(buildPanel(jobs));
  await interaction.followUp({ content: notice, flags: MessageFlags.Ephemeral });
}

// ── Modal de edición ────────────────────────────────────────────────────────

async function openEditModal(
  interaction: ButtonInteraction,
  jobKey: string,
  context: BotContext,
): Promise<void> {
  const job = await context.database.getScheduledJob(jobKey);
  if (!job) {
    await refreshPanelOrNotice(interaction, context, 'Ese evento ya no existe.');
    return;
  }

  const modal = new ModalBuilder()
    .setCustomId(`eventos_modal:${jobKey}`)
    .setTitle(`Editar evento: ${truncateText(jobKey, 40)}`);

  const channelRow = new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
    new TextInputBuilder()
      .setCustomId('channel')
      .setLabel('ID del canal (vacío = sin cambio)')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('1557904479213461615')
      .setValue(job.channelId)
      .setRequired(false)
      .setMaxLength(20),
  );
  const scheduleRow = new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
    new TextInputBuilder()
      .setCustomId('schedule')
      .setLabel('Horario: "lunes 20:00" o "cada 15 min" (vacío = sin cambio)')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('lunes 20:00')
      .setValue(scheduleToInputValue(job))
      .setRequired(false)
      .setMaxLength(40),
  );
  const enabledRow = new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
    new TextInputBuilder()
      .setCustomId('enabled')
      .setLabel('Activo: true / false (vacío = sin cambio)')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('true')
      .setValue(job.enabled ? 'true' : 'false')
      .setRequired(false)
      .setMaxLength(10),
  );

  modal.addComponents(channelRow, scheduleRow, enabledRow);
  await interaction.showModal(modal);
}

const DAY_WORDS: Record<string, number> = {
  dom: 0, domingo: 0, sun: 0, sunday: 0,
  lun: 1, lunes: 1, mon: 1, monday: 1,
  mar: 2, martes: 2, tue: 2, tuesday: 2,
  mie: 3, 'mié': 3, miercoles: 3, 'miércoles': 3, wed: 3, wednesday: 3,
  jue: 4, jueves: 4, thu: 4, thursday: 4,
  vie: 5, viernes: 5, fri: 5, friday: 5,
  sab: 6, sabado: 6, 'sábado': 6, sat: 6, saturday: 6,
};

interface ParsedSchedule {
  scheduleKind: ScheduledJobSchedule;
  dayOfWeek: number | null;
  hour: number;
  minute: number;
  intervalMinutes: number | null;
}

/**
 * Parsea la entrada del modal: `null` = vacío (sin cambio), `'invalid'` =
 * formato no reconocido, o el horario parseado.
 */
function parseScheduleInput(raw: string): ParsedSchedule | null | 'invalid' {
  const text = raw.trim().toLowerCase();
  if (!text) return null;

  const interval = /^cada\s+(\d{1,4})\s*min(?:utos)?$/.exec(text);
  if (interval) {
    const minutes = Number(interval[1]);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 10_080) return 'invalid';
    return {
      scheduleKind: 'interval',
      dayOfWeek: null,
      hour: 0,
      minute: 0,
      intervalMinutes: minutes,
    };
  }

  const weekly =
    /^(?:todos\s+los\s+)?([a-záéíóúñ]+)\s+(?:a\s+las\s+)?(\d{1,2}):(\d{2})$/.exec(text);
  if (weekly) {
    const day = DAY_WORDS[weekly[1] ?? ''];
    const hour = Number(weekly[2]);
    const minute = Number(weekly[3]);
    if (day === undefined || !Number.isFinite(hour) || !Number.isFinite(minute)) return 'invalid';
    if (hour > 23 || minute > 59) return 'invalid';
    return {
      scheduleKind: 'weekly',
      dayOfWeek: day,
      hour,
      minute,
      intervalMinutes: null,
    };
  }

  return 'invalid';
}

function parseEnabledInput(raw: string): boolean | null | 'invalid' {
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (['true', 'si', 'sí', 's', '1', 'on', 'activar', 'activo'].includes(text)) return true;
  if (['false', 'no', 'n', '0', 'off', 'pausar', 'pausado', 'desactivar'].includes(text)) {
    return false;
  }
  return 'invalid';
}

export async function handleEventosModal(
  interaction: ModalSubmitInteraction,
  context: BotContext,
): Promise<void> {
  if (!isAdmin(interaction)) {
    await interaction.reply({ content: '⛔ Solo administradores.', flags: MessageFlags.Ephemeral });
    return;
  }

  const jobKey = interaction.customId.split(':')[1];
  if (!jobKey) {
    await interaction.reply({ content: 'Modal no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  const job = await context.database.getScheduledJob(jobKey);
  if (!job) {
    await interaction.reply({
      content: 'Ese evento ya no existe.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Canal (opcional): debe ser un snowflake válido.
  const channelRaw = interaction.fields.getTextInputValue('channel').trim();
  if (channelRaw && !/^\d{17,20}$/.test(channelRaw)) {
    await interaction.reply({
      content: '❌ El ID del canal no es válido (debe ser un snowflake numérico de Discord).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const channelId = channelRaw || job.channelId;

  // Horario (opcional).
  const scheduleRaw = interaction.fields.getTextInputValue('schedule');
  const parsedSchedule = parseScheduleInput(scheduleRaw);
  if (parsedSchedule === 'invalid') {
    await interaction.reply({
      content:
        '❌ Horario no reconocido. Usa `lunes 20:00` (día + hora, America/Bogota) o `cada 15 min`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const schedule = parsedSchedule ?? {
    scheduleKind: job.scheduleKind,
    dayOfWeek: job.dayOfWeek,
    hour: job.hour,
    minute: job.minute,
    intervalMinutes: job.intervalMinutes,
  };

  // Enabled (opcional).
  const enabledRaw = interaction.fields.getTextInputValue('enabled');
  const parsedEnabled = parseEnabledInput(enabledRaw);
  if (parsedEnabled === 'invalid') {
    await interaction.reply({
      content: '❌ El estado debe ser `true` o `false` (o déjalo vacío).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const enabled = parsedEnabled ?? job.enabled;

  const updated = await context.database.updateScheduledJob(jobKey, {
    channelId,
    scheduleKind: schedule.scheduleKind,
    dayOfWeek: schedule.dayOfWeek,
    hour: schedule.hour,
    minute: schedule.minute,
    intervalMinutes: schedule.intervalMinutes,
  });
  if (!updated) {
    await interaction.reply({
      content: 'No pude actualizar el evento (¿ya no existe?).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Enabled se aplica aparte (mismo UPDATE lógico, segunda consulta simple).
  if (enabled !== job.enabled) {
    await context.database.setScheduledJobEnabled(jobKey, enabled);
  }

  logger.info('Evento editado desde /eventos', {
    jobKey,
    channelId,
    schedule: describeSchedule({ ...job, ...schedule }),
    enabled,
  });

  await interaction.reply({
    content: `✅ Evento \`${jobKey}\` actualizado. Ejecuta \`/eventos\` de nuevo para ver el panel.`,
    flags: MessageFlags.Ephemeral,
  });
}

function isAdmin(interaction: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
}

export const command: SlashCommand = { data, execute };
