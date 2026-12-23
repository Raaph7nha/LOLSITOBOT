import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { AppConfig } from '../config/env.js';
import type { BotContext } from '../types/bot.js';
import type {
  ClashEvent,
  ClashSignup,
  DefaultScheduledJob,
  ScheduledJob,
} from '../types/app.js';
import { runCustomEventReminders } from '../services/customEventService.js';
import { runDigestSweep } from '../services/digestService.js';
import { runPartyLobbyExpiry } from '../services/partyLobbyService.js';
import { sendWeeklyReport } from '../services/weeklyReportService.js';
import { logger } from '../utils/logger.js';
import {
  bogotaDayStartMs,
  bogotaParts,
  formatBogotaDateTime,
  weekdayNameEs,
} from '../utils/time.js';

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
      jobKey: 'clash',
      jobType: 'clash',
      name: 'Recordatorios de Clash (24 h y 1 h antes)',
      channelId: config.eventsChannelId,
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

/** Ejecuta el job según su tipo (lo usa el worker; /eventos gestiona el panel). */
export async function executeScheduledJob(
  context: BotContext,
  job: ScheduledJob,
): Promise<void> {
  switch (job.jobType) {
    case 'weekly_report':
      await sendWeeklyReport(context, job.channelId);
      return;
    case 'skins':
      // Job obsoleto (el resumen de skins se eliminó junto con /ofertas-skins);
      // el registro se borra al arrancar, por si acaso se ignora sin error.
      logger.info('Job de skins obsoleto ignorado', { jobKey: job.jobKey });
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
  // Reutiliza la misma banner_url de clash_events (persistida al crear el
  // aviso): sin nuevas llamadas a Gemini ni a Cloudinary.
  if (event.bannerUrl) embed.setImage(event.bannerUrl);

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

      // Avisos de eventos personalizados (/crear-evento): 1 hora antes y al
      // iniciar (dedup atómico en Neon: reminded_1h_at / started_announced_at).
      // Try/catch propio: un fallo aquí no afecta a los jobs del scheduler.
      try {
        await runCustomEventReminders(this.options.context);
      } catch (error) {
        logger.error('Falló el barrido de recordatorios de eventos personalizados', {
          error,
        });
      }

      // Salas /buscar-equipo: expiración automática de las salas `open` con
      // más de 2 horas de antigüedad (`status = 'expired'` + botones
      // deshabilitados). Try/catch propio: un fallo aquí no afecta al scheduler.
      try {
        await runPartyLobbyExpiry(this.options.context);
      } catch (error) {
        logger.error('Falló el barrido de expiración de salas /buscar-equipo', {
          error,
        });
      }

      // Digest anti-spotlight/nocturno de las alertas LOLSITO: publica los
      // eventos pendientes de `pending_digest_events` (sin menciones) cuando
      // hay ≥2 jugadores pendientes/activos, al salir de la franja nocturna
      // America/Bogota o cuando la cola de día estanca. Try/catch propio: un
      // fallo aquí no afecta al scheduler.
      try {
        await runDigestSweep(this.options.context);
      } catch (error) {
        logger.error('Falló el barrido del digest de alertas LOLSITO', { error });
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
