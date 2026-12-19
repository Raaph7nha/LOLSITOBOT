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
import type {
  ClashEvent,
  CustomEvent,
  ScheduledJob,
  ScheduledJobSchedule,
  Tournament,
} from '../types/app.js';
import {
  deleteGuildScheduledEvent,
  getDiscordErrorCode,
  scheduledEventUrl,
} from '../services/discordEventService.js';
import { cleanupEventBanner } from '../services/customEventService.js';
import { escapeMarkdown } from '../utils/text.js';
import { formatBogotaDateTime, weekdayNameEs } from '../utils/time.js';
import { logger } from '../utils/logger.js';
import { truncate as truncateText } from '../utils/format.js';

/**
 * `/eventos` (solo admins): panel único de eventos programados. Reemplaza al
 * antiguo `/agenda-bot`. Muestra los jobs de `scheduled_jobs` (Neon), los
 * avisos de Clash abiertos (`clash_events`) y los torneos activos
 * (`tournaments`) y los eventos personalizados (`custom_events`,
 * `/crear-evento`) con un menú de selección y acciones interactivas:
 * - ✏️ Editar: modal para actualizar canal, horario/cron o enabled.
 * - ⏯️ Activar/Pausar: alterna `enabled` y refresca el panel.
 * - 🗑️ Eliminar: confirmación rápida y borrado del registro. En avisos de
 *   Clash, torneos y eventos personalizados también elimina su evento nativo de Discord
 *   (`discord_event_id`) si existe.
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

  const data = await loadEventPanelData(context);
  if (
    data.jobs.length === 0 &&
    data.clashEvents.length === 0 &&
    data.tournaments.length === 0 &&
    data.customEvents.length === 0
  ) {
    await interaction.editReply({
      content:
        'No hay eventos programados (`scheduled_jobs`, avisos de Clash abiertos, torneos activos ni eventos personalizados).',
    });
    return;
  }

  await interaction.editReply(buildPanel(data));
}

// ── Panel ───────────────────────────────────────────────────────────────────

/** Datos que alimentan el panel de `/eventos`. */
interface EventPanelData {
  jobs: ScheduledJob[];
  clashEvents: ClashEvent[];
  tournaments: Tournament[];
  customEvents: CustomEvent[];
}

async function loadEventPanelData(context: BotContext): Promise<EventPanelData> {
  const [jobs, clashEvents, tournaments, customEvents] = await Promise.all([
    context.database.listScheduledJobs(),
    context.database.listOpenClashEvents(),
    context.database.listActiveTournaments(),
    context.database.listCustomEvents(),
  ]);
  return { jobs, clashEvents, tournaments, customEvents };
}

function hasPanelData(data: EventPanelData): boolean {
  return (
    data.jobs.length +
    data.clashEvents.length +
    data.tournaments.length +
    data.customEvents.length >
    0
  );
}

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

function buildPanel(data: EventPanelData): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const lines: string[] = data.jobs.map((job) =>
    [
      `**${job.jobKey}** ${job.enabled ? '✅ activo' : '⏸️ pausado'}`,
      `└ ${escapeMarkdown(job.name)} · tipo \`${job.jobType}\``,
      `└ programación: ${describeSchedule(job)}`,
      `└ canal: <#${job.channelId}>`,
      `└ última ejecución: ${job.lastRunAt ? formatBogotaDateTime(Date.parse(job.lastRunAt)) : 'nunca'}`,
    ].join('\n'),
  );

  for (const event of data.clashEvents) {
    lines.push(
      [
        `**clash #${event.id}** ⚔️ ${escapeMarkdown(event.title)}`,
        `└ aviso de Clash abierto · inicio: ${formatBogotaDateTime(Date.parse(event.startsAt))} (hora Colombia)`,
        `└ canal: <#${event.channelId}>${event.discordEventId ? ' · 📅 evento nativo' : ''}`,
      ].join('\n'),
    );
  }

  for (const tournament of data.tournaments) {
    lines.push(
      [
        `**torneo #${tournament.id}** 🏆 ${escapeMarkdown(tournament.name)}`,
        `└ estado: ${tournament.status}${
          tournament.startsAt
            ? ` · inicio: ${formatBogotaDateTime(Date.parse(tournament.startsAt))} (hora Colombia)`
            : ''
        }`,
        `└ canal: <#${tournament.channelId}>${tournament.discordEventId ? ' · 📅 evento nativo' : ''}`,
      ].join('\n'),
    );
  }

  for (const event of data.customEvents) {
    lines.push(
      [
        `**evento #${event.id}** 🎉 ${escapeMarkdown(event.title)}`,
        `└ ${
          event.status === 'started'
            ? '🟢 started'
            : `inicio: ${formatBogotaDateTime(Date.parse(event.startsAt))} (hora Colombia)`
        }`,
        `└ canal: <#${event.channelId}>${event.discordEventId ? ' · 📅 evento nativo' : ''} · ✅ ${event.goingIds.length} / 🤔 ${event.maybeIds.length}`,
      ].join('\n'),
    );
  }

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle('🗓️ Eventos programados (jobs · Clash · torneos · personalizados)')
    .setDescription(lines.join('\n\n'))
    .setFooter({
      text:
        'Jobs: editar/pausar/eliminar · Clash, torneos y eventos personalizados: eliminar (incluye su evento nativo de Discord)',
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
          [
            ...data.jobs.map((job) => ({
              label: truncateText(`${job.jobKey} — ${job.name}`, 100),
              value: truncateText(`job:${job.jobKey}`, 100),
            })),
            ...data.clashEvents.map((event) => ({
              label: truncateText(`Clash #${event.id} — ${event.title}`, 100),
              value: truncateText(`native:clash:${event.id}`, 100),
            })),
            ...data.tournaments.map((tournament) => ({
              label: truncateText(`Torneo #${tournament.id} — ${tournament.name}`, 100),
              value: truncateText(`native:torneo:${tournament.id}`, 100),
            })),
            ...data.customEvents.map((event) => ({
              label: truncateText(`#${event.id} — ${event.title}`, 100),
              value: truncateText(`custom:${event.id}`, 100),
            })),
          ]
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

  const value = interaction.values[0];
  if (!value) {
    await interaction.reply({ content: 'No recibí ningún evento.', flags: MessageFlags.Ephemeral });
    return;
  }

  const [kind, subkind, refText] = value.split(':');

  // Eventos personalizados (/crear-evento): valor `custom:<id>`.
  if (kind === 'custom') {
    const targetId = Number(subkind);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      await interaction.reply({ content: 'Evento no reconocido.', flags: MessageFlags.Ephemeral });
      return;
    }
    const customEvent = await context.database.getCustomEvent(targetId);
    if (!customEvent) {
      await refreshPanelOrNotice(
        interaction,
        context,
        'Ese evento personalizado ya no existe.',
      );
      return;
    }
    await interaction.update(
      buildCustomEventDetail(customEvent, interaction.guild?.id ?? null),
    );
    return;
  }

  // Eventos nativos de Discord: avisos de Clash y torneos activos.
  if (kind === 'native' && (subkind === 'clash' || subkind === 'torneo')) {
    const targetId = Number(refText);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      await interaction.reply({ content: 'Evento no reconocido.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (subkind === 'clash') {
      const event = await context.database.getClashEvent(targetId);
      if (!event || event.status !== 'abierto') {
        await refreshPanelOrNotice(
          interaction,
          context,
          'Ese aviso de Clash ya no existe (o ya está cerrado).',
        );
        return;
      }
      await interaction.update(buildClashDetail(event, interaction.guild?.id ?? null));
      return;
    }
    const tournament = await context.database.getTournament(targetId);
    if (!tournament || tournament.status === 'cerrado') {
      await refreshPanelOrNotice(interaction, context, 'Ese torneo ya no está activo.');
      return;
    }
    await interaction.update(buildTournamentDetail(tournament, interaction.guild?.id ?? null));
    return;
  }

  // scheduled_jobs: valor `job:<jobKey>` (o el jobKey a secas, por compatibilidad).
  const jobKey = kind === 'job' ? subkind : value;
  if (!jobKey) {
    await interaction.reply({ content: 'Evento no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  const job = await context.database.getScheduledJob(jobKey);
  if (!job) {
    const data = await loadEventPanelData(context);
    await interaction.update(
      hasPanelData(data)
        ? buildPanel(data)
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

  // Formato de customId: `eventos_<accion>` o `eventos_<accion>:<args...>`
  // (p. ej. `eventos_delconfirm:weekly_report`, `eventos_delcancel` o
  // `eventos_delete:native:clash:5`). El prefijo exacto es `eventos_` (con
  // guion bajo): el router global de index.ts enruta por `startsWith('eventos_')`.
  const [head, ...args] = interaction.customId.split(':');
  if (head === undefined || !head.startsWith('eventos_')) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }
  const action = head.slice('eventos_'.length);
  if (!action) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  // ── Eventos nativos de Discord (aviso de Clash / torneo): solo eliminación ──
  if (args[0] === 'native') {
    const subkind = args[1];
    if (subkind !== 'clash' && subkind !== 'torneo' && subkind !== 'custom') {
      await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
      return;
    }
    const targetId = Number(args[2]);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (action === 'delete') {
      await showNativeDeleteConfirm(interaction, context, subkind, targetId);
      return;
    }
    if (action === 'delconfirm') {
      await deleteClashOrTournament(interaction, context, subkind, targetId);
      return;
    }
    if (action === 'delcancel') {
      await refreshPanelOrNotice(interaction, context, '❌ Eliminación cancelada.');
      return;
    }
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  // ── scheduled_jobs (flujo existente) ──
  if (action === 'delcancel') {
    await refreshPanelOrNotice(interaction, context, '❌ Eliminación cancelada.');
    return;
  }

  const jobKey = args[0];
  if (!jobKey) {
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
    await interaction.update(buildPanel(await loadEventPanelData(context)));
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
    await interaction.update(
      deleted
        ? deletedNoticeEmbed(
            `El registro \`${jobKey}\` de \`scheduled_jobs\` (Neon) fue eliminado.`,
          )
        : { content: 'Ese evento ya no existía.', embeds: [], components: [] },
    );
    return;
  }

  await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
}

async function refreshPanelOrNotice(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  context: BotContext,
  notice: string,
): Promise<void> {
  const data = await loadEventPanelData(context);
  if (!hasPanelData(data)) {
    await interaction.update({ content: notice, embeds: [], components: [] });
    return;
  }
  await interaction.update(buildPanel(data));
  await interaction.followUp({ content: notice, flags: MessageFlags.Ephemeral });
}

// ── Eventos nativos de Discord: avisos de Clash y torneos ───────────────────

function nativeDeleteConfirmRow(
  kind: 'clash' | 'torneo' | 'custom',
  targetId: number,
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`eventos_delconfirm:native:${kind}:${targetId}`)
      .setLabel('Sí, eliminar')
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('eventos_delcancel')
      .setLabel('Cancelar')
      .setEmoji('❌')
      .setStyle(ButtonStyle.Secondary),
  );
}

function buildClashDetail(
  event: ClashEvent,
  guildId: string | null,
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] } {
  const nativeLine =
    event.discordEventId && guildId
      ? `Evento nativo de Discord: ${scheduledEventUrl(guildId, event.discordEventId)}`
      : 'Evento nativo de Discord: ninguno';
  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(`⚔️ Clash #${event.id} — ${event.title}`)
    .setDescription(
      [
        'Tipo: aviso de Clash (inscripción con botones Voy/Suplente/Paso)',
        `Inicio: **${formatBogotaDateTime(Date.parse(event.startsAt))}** (America/Bogota)`,
        event.description ? `Detalles: ${escapeMarkdown(event.description)}` : null,
        `Canal del aviso: <#${event.channelId}>`,
        nativeLine,
        '',
        '⚠️ Eliminar cerrará el aviso en el hub y borrará el evento nativo de Discord (si existe).',
      ]
        .filter((line): line is string => line !== null)
        .join('\n'),
    )
    .setFooter({ text: 'Elige una acción' })
    .setTimestamp(new Date());

  return {
    embeds: [embed],
    components: [nativeDeleteConfirmRow('clash', event.id)],
  };
}

/** Detalle de un evento personalizado (/crear-evento) en el panel /eventos. */
function buildCustomEventDetail(
  event: CustomEvent,
  guildId: string | null,
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] } {
  const nativeLine =
    event.discordEventId && guildId
      ? `Evento nativo de Discord: ${scheduledEventUrl(guildId, event.discordEventId)}`
      : 'Evento nativo de Discord: ninguno';
  const embed = new EmbedBuilder()
    .setColor(event.status === 'started' ? COLORS.neutral : COLORS.brand)
    .setTitle(`🎉 Evento #${event.id} — ${event.title}`)
    .setDescription(
      [
        'Tipo: evento personalizado (`/crear-evento`)',
        event.status === 'started'
          ? 'Estado: 🟢 started'
          : `Inicio: **${formatBogotaDateTime(Date.parse(event.startsAt))}** (America/Bogota)`,
        event.description ? `Detalles: ${escapeMarkdown(event.description)}` : null,
        `Canal del anuncio: <#${event.channelId}>`,
        `Asistencia: ✅ ${event.goingIds.length} Voy · 🤔 ${event.maybeIds.length} Tal vez`,
        nativeLine,
        '',
        '⚠️ Eliminar borrará el anuncio y el evento nativo de Discord (si existe).',
      ]
        .filter((line): line is string => line !== null)
        .join('\n'),
    )
    .setFooter({ text: 'Elige una acción' })
    .setTimestamp(new Date());

  return {
    embeds: [embed],
    components: [nativeDeleteConfirmRow('custom', event.id)],
  };
}

function buildTournamentDetail(
  tournament: Tournament,
  guildId: string | null,
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] } {
  const nativeLine =
    tournament.discordEventId && guildId
      ? `Evento nativo de Discord: ${scheduledEventUrl(guildId, tournament.discordEventId)}`
      : 'Evento nativo de Discord: ninguno';
  const embed = new EmbedBuilder()
    .setColor(COLORS.purple)
    .setTitle(`🏆 Torneo #${tournament.id} — ${tournament.name}`)
    .setDescription(
      [
        'Tipo: torneo 1v1 ARAM',
        `Estado: \`${tournament.status}\``,
        tournament.startsAt
          ? `Inicio previsto: **${formatBogotaDateTime(Date.parse(tournament.startsAt))}** (America/Bogota)`
          : 'Inicio previsto: sin fecha fijada',
        `Canal del anuncio: <#${tournament.channelId}>`,
        nativeLine,
        '',
        '⚠️ Eliminar cancelará el torneo y borrará el evento nativo de Discord (si existe).',
      ].join('\n'),
    )
    .setFooter({ text: 'Elige una acción' })
    .setTimestamp(new Date());

  return {
    embeds: [embed],
    components: [nativeDeleteConfirmRow('torneo', tournament.id)],
  };
}

async function showNativeDeleteConfirm(
  interaction: ButtonInteraction,
  context: BotContext,
  kind: 'clash' | 'torneo' | 'custom',
  targetId: number,
): Promise<void> {
  if (kind === 'clash') {
    const event = await context.database.getClashEvent(targetId);
    if (!event || event.status !== 'abierto') {
      await refreshPanelOrNotice(
        interaction,
        context,
        'Ese aviso de Clash ya no existe (o ya está cerrado).',
      );
      return;
    }
    const nativeNote = event.discordEventId
      ? ' También se eliminará su evento nativo de Discord.'
      : '';
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.tilt)
          .setTitle('🗑️ ¿Eliminar este aviso de Clash?')
          .setDescription(
            `Se eliminará el aviso **${escapeMarkdown(event.title)}** (#${event.id}): su registro en Neon, su mensaje en el hub${nativeNote} Esta acción no se puede deshacer.`,
          )
          .setTimestamp(new Date()),
      ],
      components: [nativeDeleteConfirmRow('clash', event.id)],
    });
    return;
  }

  if (kind === 'custom') {
    const event = await context.database.getCustomEvent(targetId);
    if (!event) {
      await refreshPanelOrNotice(
        interaction,
        context,
        'Ese evento personalizado ya no existe.',
      );
      return;
    }
    const nativeNote = event.discordEventId
      ? ' También se eliminará su evento nativo de Discord.'
      : '';
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.tilt)
          .setTitle('🗑️ ¿Eliminar este evento personalizado?')
          .setDescription(
            `Se eliminará el evento **${escapeMarkdown(event.title)}** (#${event.id}): su registro en Neon y su anuncio en el canal${nativeNote} Esta acción no se puede deshacer.`,
          )
          .setTimestamp(new Date()),
      ],
      components: [nativeDeleteConfirmRow('custom', event.id)],
    });
    return;
  }

  const tournament = await context.database.getTournament(targetId);
  if (!tournament || tournament.status === 'cerrado') {
    await refreshPanelOrNotice(interaction, context, 'Ese torneo ya no está activo.');
    return;
  }
  const nativeNote = tournament.discordEventId
    ? ' También se eliminará su evento nativo de Discord.'
    : '';
  await interaction.update({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.tilt)
        .setTitle('🗑️ ¿Eliminar este torneo?')
        .setDescription(
          `Se eliminará el torneo **${escapeMarkdown(tournament.name)}** (#${tournament.id}): su registro en Neon (inscripciones y llaves)${nativeNote} Esta acción no se puede deshacer.`,
        )
        .setTimestamp(new Date()),
    ],
    components: [nativeDeleteConfirmRow('torneo', tournament.id)],
  });
}

async function deleteClashOrTournament(
  interaction: ButtonInteraction,
  context: BotContext,
  kind: 'clash' | 'torneo' | 'custom',
  targetId: number,
): Promise<void> {
  const guild = interaction.guild;

  if (kind === 'clash') {
    const event = await context.database.getClashEvent(targetId);
    if (!event) {
      await refreshPanelOrNotice(interaction, context, 'Ese aviso de Clash ya no existe.');
      return;
    }

    // 1) Evento nativo de Discord (best effort: 50013/10070 se toleran con WARN).
    const nativeDeleted =
      event.discordEventId && guild
        ? await deleteGuildScheduledEvent(guild, event.discordEventId)
        : false;

    // 2) Mensaje del aviso en el hub: se elimina o, si no puede borrarse, se
    //    marca como cancelado. El error 10008 (Unknown Message) se tolera.
    const messageState = await cancelClashAnnouncementMessage(context, event);

    // 3) Registro en Neon (clash_signups se borra en cascada).
    const deleted = await context.database.deleteClashEvent(event.id);

    logger.info('Aviso de Clash eliminado desde /eventos', {
      eventId: event.id,
      hadDiscordEvent: event.discordEventId !== null,
      nativeDeleted,
      messageState,
      deleted,
      adminId: interaction.user.id,
    });

    await interaction.update(
      deleted
        ? deletedNoticeEmbed(
            [
              `Se eliminó el aviso de Clash **${escapeMarkdown(event.title)}** (#${event.id}).`,
              nativeDeleted ? '✅ Evento nativo de Discord eliminado.' : null,
              messageState === 'deleted'
                ? '✅ Mensaje del hub eliminado.'
                : messageState === 'marked'
                  ? '⚠️ El mensaje del hub quedó marcado como cancelado.'
                  : null,
            ]
              .filter((line): line is string => line !== null)
              .join('\n'),
          )
        : {
            content: 'Ese aviso de Clash ya no existía en la base de datos.',
            embeds: [],
            components: [],
          },
    );
    return;
  }

  if (kind === 'custom') {
    const event = await context.database.getCustomEvent(targetId);
    if (!event) {
      await refreshPanelOrNotice(
        interaction,
        context,
        'Ese evento personalizado ya no existe.',
      );
      return;
    }

    // 1) Evento nativo de Discord (best effort: 50013/10070 se toleran con WARN).
    const nativeDeleted =
      event.discordEventId && guild
        ? await deleteGuildScheduledEvent(guild, event.discordEventId)
        : false;

    // 2) Mensaje del anuncio en el canal: se elimina o, si no puede borrarse,
    //    se marca como eliminado. El error 10008 (Unknown Message) se tolera.
    const messageState = await cancelCustomEventMessage(context, event);

    // 3) Registro en Neon.
    const deleted = await context.database.deleteCustomEvent(event.id);

    // 4) Limpieza del banner IA en Cloudinary (best effort, nunca bloquea ni
    //    lanza): solo si ningún otro evento sigue usando el mismo public_id.
    if (deleted && event.bannerPublicId) {
      void cleanupEventBanner(context, event);
    }

    logger.info('Evento personalizado eliminado desde /eventos', {
      eventId: event.id,
      hadDiscordEvent: event.discordEventId !== null,
      nativeDeleted,
      messageState,
      deleted,
      adminId: interaction.user.id,
    });

    await interaction.update(
      deleted
        ? deletedNoticeEmbed(
            [
              `Se eliminó el evento personalizado **${escapeMarkdown(event.title)}** (#${event.id}).`,
              nativeDeleted ? '✅ Evento nativo de Discord eliminado.' : null,
              messageState === 'deleted'
                ? '✅ Mensaje del anuncio eliminado.'
                : messageState === 'marked'
                  ? '⚠️ El mensaje del anuncio quedó marcado como eliminado.'
                  : null,
            ]
              .filter((line): line is string => line !== null)
              .join('\n'),
          )
        : {
            content: 'Ese evento personalizado ya no existía en la base de datos.',
            embeds: [],
            components: [],
          },
    );
    return;
  }

  const tournament = await context.database.getTournament(targetId);
  if (!tournament) {
    await refreshPanelOrNotice(interaction, context, 'Ese torneo ya no existe.');
    return;
  }

  // Evento nativo de Discord (best effort: 50013/10070 se toleran con WARN).
  const nativeDeleted =
    tournament.discordEventId && guild
      ? await deleteGuildScheduledEvent(guild, tournament.discordEventId)
      : false;

  // Registro en Neon (inscripciones y encuentros se borran en cascada).
  const deleted = await context.database.deleteTournament(tournament.id);

  logger.info('Torneo eliminado desde /eventos', {
    tournamentId: tournament.id,
    hadDiscordEvent: tournament.discordEventId !== null,
    nativeDeleted,
    deleted,
    adminId: interaction.user.id,
  });

  await interaction.update(
    deleted
      ? deletedNoticeEmbed(
          [
            `Se eliminó el torneo 1v1 ARAM **${escapeMarkdown(tournament.name)}** (#${tournament.id}).`,
            nativeDeleted ? '✅ Evento nativo de Discord eliminado.' : null,
          ]
            .filter((line): line is string => line !== null)
            .join('\n'),
        )
      : {
          content: 'Ese torneo ya no existía en la base de datos.',
          embeds: [],
          components: [],
        },
  );
}

/**
 * Elimina el mensaje del aviso de Clash publicado en el hub. Si el borrado
 * falla por un motivo distinto de 10008 (Unknown Message), intenta marcar el
 * embed como cancelado. Devuelve el estado final para logs y confirmación.
 */
async function cancelClashAnnouncementMessage(
  context: BotContext,
  event: ClashEvent,
): Promise<'deleted' | 'marked' | 'none'> {
  if (!event.messageId) return 'none';
  try {
    const channel = await context.client.channels.fetch(event.channelId);
    if (!channel || !channel.isTextBased()) return 'none';
    const message = await channel.messages.fetch(event.messageId);
    try {
      await message.delete();
      return 'deleted';
    } catch (deleteError) {
      // 10008: el mensaje ya no existe — no hay nada más que hacer.
      if (getDiscordErrorCode(deleteError) === 10008) return 'none';
      logger.warn(
        'No se pudo eliminar el mensaje del aviso de Clash; se marcará como cancelado',
        { eventId: event.id, error: deleteError },
      );
      await message
        .edit({ embeds: [buildCancelledClashEmbed(event)], components: [] })
        .catch(() => undefined);
      return 'marked';
    }
  } catch (error) {
    if (getDiscordErrorCode(error) === 10008) return 'none';
    logger.warn('No se pudo gestionar el mensaje del aviso de Clash', {
      eventId: event.id,
      error,
    });
    return 'none';
  }
}

/** Embed que sustituye al aviso cuando no puede eliminarse (cancelado). */
function buildCancelledClashEmbed(event: ClashEvent): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.neutral)
    .setTitle(`❌ Aviso de Clash cancelado: ${event.title}`)
    .setDescription(
      [
        `El aviso **#${event.id}** fue eliminado por un administrador.`,
        'Las inscripciones (Voy/Suplente/Paso) ya no están activas.',
      ].join('\n'),
    )
    .setTimestamp(new Date());
}

/**
 * Elimina el mensaje de anuncio de un evento personalizado. Si el borrado
 * falla por un motivo distinto de 10008 (Unknown Message), intenta marcarlo
 * como eliminado. Devuelve el estado final para logs y confirmación.
 */
async function cancelCustomEventMessage(
  context: BotContext,
  event: CustomEvent,
): Promise<'deleted' | 'marked' | 'none'> {
  if (!event.messageId) return 'none';
  try {
    const channel = await context.client.channels.fetch(event.channelId);
    if (!channel || !channel.isTextBased()) return 'none';
    const message = await channel.messages.fetch(event.messageId);
    try {
      await message.delete();
      return 'deleted';
    } catch (deleteError) {
      // 10008: el mensaje ya no existe — no hay nada más que hacer.
      if (getDiscordErrorCode(deleteError) === 10008) return 'none';
      logger.warn(
        'No se pudo eliminar el mensaje del evento personalizado; se marcará como eliminado',
        { eventId: event.id, error: deleteError },
      );
      await message
        .edit({
          embeds: [
            new EmbedBuilder()
              .setColor(COLORS.neutral)
              .setTitle(`❌ Evento eliminado: ${event.title}`)
              .setDescription(
                'Un administrador eliminó este evento; las inscripciones ya no están activas.',
              )
              .setTimestamp(new Date()),
          ],
          components: [],
        })
        .catch(() => undefined);
      return 'marked';
    }
  } catch (error) {
    if (getDiscordErrorCode(error) === 10008) return 'none';
    logger.warn('No se pudo gestionar el mensaje del evento personalizado', {
      eventId: event.id,
      error,
    });
    return 'none';
  }
}

/** Confirmación final del borrado: embed sin botones (limpia la confirmación). */
function deletedNoticeEmbed(description: string): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  return {
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.win)
        .setTitle('🗑️ Evento eliminado')
        .setDescription(description)
        .setTimestamp(new Date()),
    ],
    components: [],
  };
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
