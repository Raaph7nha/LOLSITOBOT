import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { AppConfig } from '../config/env.js';
import type { BotContext } from '../types/bot.js';
import type {
  ClashEvent,
  ClashSignup,
  DefaultScheduledJob,
  ScheduledJob,
  SkinDeal,
} from '../types/app.js';
import { sendWeeklyReport } from '../services/weeklyReportService.js';
import { logger } from '../utils/logger.js';
import {
  bogotaDayStartMs,
  bogotaParts,
  formatBogotaDateTime,
  weekdayNameEs,
} from '../utils/time.js';
import { escapeMarkdown } from '../utils/text.js';

/** El scheduler revisa la agenda cada minuto. */
export const SCHEDULER_TICK_MS = 60_000;

/**
 * Jobs por defecto (se siembran de forma idempotente al arrancar; los cambios
 * hechos en la BD —p. ej. el canal— sobreviven a reinicios de Render porque el
 * INSERT usa ON CONFLICT DO NOTHING y el dedup vive en `last_run_at`).
 */
export function buildDefaultScheduledJobs(config: AppConfig): DefaultScheduledJob[] {
  return [
    {
      jobKey: 'weekly_report',
      jobType: 'weekly_report',
      name: 'Reporte semanal de la comunidad',
      channelId: config.weeklyReportChannelId,
      scheduleKind: 'weekly',
      dayOfWeek: 1, // lunes
      hour: 20, // 20:00 America/Bogota
      minute: 0,
      intervalMinutes: null,
    },
    {
      jobKey: 'skins',
      jobType: 'skins',
      name: 'Resumen de ofertas de skins',
      channelId: config.eventsHubChannelId,
      scheduleKind: 'weekly',
      dayOfWeek: 5, // viernes
      hour: 18, // 18:00 America/Bogota
      minute: 0,
      intervalMinutes: null,
    },
    {
      jobKey: 'clash',
      jobType: 'clash',
      name: 'Recordatorios de Clash (24 h y 1 h antes)',
      channelId: config.eventsHubChannelId,
      scheduleKind: 'interval',
      dayOfWeek: null,
      hour: 0,
      minute: 0,
      intervalMinutes: 15,
    },
  ];
}

/** ¿El job debe ejecutarse ahora? Deduplica por `last_run_at` (persistido en Neon). */
export function isJobDue(job: ScheduledJob, nowMs: number): boolean {
  if (job.scheduleKind === 'interval') {
    if (!job.lastRunAt) return true;
    const intervalMs = (job.intervalMinutes ?? 15) * 60_000;
    return nowMs - Date.parse(job.lastRunAt) >= intervalMs;
  }

  // Job semanal: disparo en la hora/minuto indicados (America/Bogota) y como
  // máximo una vez por día de Bogota (dedup tras reinicios o caídas).
  if (job.dayOfWeek === null) return false;
  const now = new Date(nowMs);
  const parts = bogotaParts(now);
  if (parts.dayOfWeek !== job.dayOfWeek || parts.hour !== job.hour) return false;
  if (parts.minute < job.minute) return false;
  if (job.lastRunAt && Date.parse(job.lastRunAt) >= bogotaDayStartMs(now)) return false;
  return true;
}

/** Ejecuta el job según su tipo (lo usan el worker y `/agenda-bot probar`). */
export async function executeScheduledJob(
  context: BotContext,
  job: ScheduledJob,
): Promise<void> {
  switch (job.jobType) {
    case 'weekly_report':
      await sendWeeklyReport(context, job.channelId);
      return;
    case 'skins':
      await runSkinsDigest(context, job.channelId);
      return;
    case 'clash':
      await runClashReminders(context);
      return;
    default: {
      const unknown: never = job.jobType;
      logger.warn('Tipo de job desconocido en el scheduler', { jobKey: job.jobKey, unknown });
    }
  }
}

// ── Handlers ────────────────────────────────────────────────────────────────

async function sendToChannel(
  context: BotContext,
  channelId: string,
  payload: { content?: string; embeds?: EmbedBuilder[] },
): Promise<void> {
  const channel = await context.client.channels.fetch(channelId);
  if (!channel || !channel.isSendable()) {
    logger.warn('Canal del job inválido; no se envió nada', { channelId });
    return;
  }
  await channel.send(payload);
}

/** Resumen semanal de ofertas de skins vigentes (job `skins`). */
async function runSkinsDigest(context: BotContext, channelId: string): Promise<void> {
  const deals = await context.database.listSkinDeals();
  if (deals.length === 0) {
    await sendToChannel(context, channelId, {
      content: '🛍️ **Resumen de skins**: no hay ofertas vigentes esta semana.',
    });
    return;
  }

  const lines = deals.map((deal: SkinDeal) => {
    const prices =
      deal.originalPrice && deal.discountPrice
        ? `~~${escapeMarkdown(deal.originalPrice)}~~ → **${escapeMarkdown(deal.discountPrice)}**`
        : deal.discountPrice
          ? `**${escapeMarkdown(deal.discountPrice)}**`
          : '_precio n/d_';
    const expiry = deal.expiresAt
      ? ` · expira ${formatBogotaDateTime(Date.parse(deal.expiresAt))}`
      : '';
    return `• **${escapeMarkdown(deal.championName)}** — ${escapeMarkdown(deal.skinName)} · **-${deal.discountPct}%** · ${prices}${expiry}`;
  });

  await sendToChannel(context, channelId, {
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.gold)
        .setTitle('🛍️ Ofertas de skins de la semana')
        .setDescription(lines.join('\n'))
        .setFooter({ text: 'Registro manual del admin · /ofertas-skins' })
        .setTimestamp(new Date()),
    ],
  });
}

/**
 * Recordatorios de Clash (job `clash`, cada 15 min): 24 h y 1 h antes del
 * inicio (hora America/Bogota) y cierre automático cuando el clash ya comenzó.
 * Los flags `reminder_*_sent` viven en la BD, así que un reinicio de Render no
 * repite recordatorios.
 */
async function runClashReminders(context: BotContext): Promise<void> {
  const db = context.database;
  const events = await db.listOpenClashEvents();
  const nowMs = Date.now();

  for (const event of events) {
    const startsMs = Date.parse(event.startsAt);
    if (Number.isNaN(startsMs)) continue;

    if (startsMs <= nowMs) {
      await db.closeClashEvent(event.id);
      logger.info('Clash cerrado por haber comenzado', { eventId: event.id });
      continue;
    }

    const hoursUntil = (startsMs - nowMs) / 3_600_000;
    if (!event.reminder24hSent && hoursUntil <= 24) {
      const signups = await db.listClashSignups(event.id);
      await sendClashReminder(context, event, signups, '24h');
      await db.markClashReminder(event.id, '24h');
    } else if (!event.reminder1hSent && hoursUntil <= 1) {
      const signups = await db.listClashSignups(event.id);
      await sendClashReminder(context, event, signups, '1h');
      await db.markClashReminder(event.id, '1h');
    }
  }
}

async function sendClashReminder(
  context: BotContext,
  event: ClashEvent,
  signups: readonly ClashSignup[],
  level: '24h' | '1h',
): Promise<void> {
  const starters = signups.filter((signup) => signup.role === 'voy');
  const substitutes = signups.filter((signup) => signup.role === 'suplente');
  const mentions = [...starters, ...substitutes].map((signup) => `<@${signup.discordId}>`);
  const hours = level === '24h' ? '24 horas' : '1 hora';

  const embed = new EmbedBuilder()
    .setColor(level === '24h' ? COLORS.info : COLORS.tilt)
    .setTitle(`⏰ El clash «${event.title}» empieza en ${hours}`)
    .setDescription(
      [
        `🕘 **Inicio:** ${formatBogotaDateTime(Date.parse(event.startsAt))} (hora Colombia)`,
        `✅ Titulares: ${starters.length > 0 ? starters.map((s) => `<@${s.discordId}>`).join(', ') : 'nadie apuntado'}`,
        `🔄 Suplentes: ${substitutes.length > 0 ? substitutes.map((s) => `<@${s.discordId}>`).join(', ') : 'ninguno'}`,
      ].join('\n'),
    )
    .setTimestamp(new Date());

  try {
    const channel = await context.client.channels.fetch(event.channelId);
    if (!channel || !channel.isSendable()) return;
    await channel.send({
      content: mentions.length > 0 ? mentions.join(' ') : undefined,
      embeds: [embed],
    });
  } catch (error) {
    logger.warn('No se pudo enviar el recordatorio de clash', { eventId: event.id, error });
  }
}

// ── Worker ──────────────────────────────────────────────────────────────────

/**
 * Scheduler persistente: cada minuto consulta `scheduled_jobs` (Neon) y ejecuta
 * los jobs vencidos. El estado de deduplicación (`last_run_at`) vive en la BD,
 * por lo que los reinicios de Render no repiten ejecuciones del mismo periodo.
 */
export class SchedulerWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly options: { context: BotContext; intervalMs?: number }) {}

  start(): void {
    if (this.timer) return;
    const intervalMs = this.options.intervalMs ?? SCHEDULER_TICK_MS;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    logger.info('Scheduler persistente iniciado', { intervalMs });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const jobs = await this.options.context.database.listScheduledJobs();
      const nowMs = Date.now();
      for (const job of jobs) {
        if (!job.enabled || !isJobDue(job, nowMs)) continue;
        try {
          await executeScheduledJob(this.options.context, job);
          await this.options.context.database.markScheduledJobRun(
            job.jobKey,
            new Date(nowMs).toISOString(),
          );
          logger.info('Job programado ejecutado', {
            jobKey: job.jobKey,
            schedule: describeSchedule(job),
          });
        } catch (error) {
          logger.error('Falló la ejecución programada', { jobKey: job.jobKey, error });
        }
      }
    } catch (error) {
      logger.error('Falló el tick del scheduler', { error });
    } finally {
      this.running = false;
    }
  }
}

function describeSchedule(job: ScheduledJob): string {
  if (job.scheduleKind === 'weekly' && job.dayOfWeek !== null) {
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${weekdayNameEs(job.dayOfWeek)} ${pad(job.hour)}:${pad(job.minute)} America/Bogota`;
  }
  return `cada ${job.intervalMinutes ?? 15} min`;
}