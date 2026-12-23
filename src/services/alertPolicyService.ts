import type { AppConfig } from '../config/env.js';
import type { BotContext } from '../types/bot.js';
import type { UserAlertMode } from '../types/app.js';
import { bogotaParts } from '../utils/time.js';
import { logger } from '../utils/logger.js';

/**
 * Política anti-spam de las alertas automáticas de LOLSITO hacia
 * `#reportes-lolsito` y el foro opcional.
 *
 * Decide, ANTES de generar el texto con Gemini, si una alerta detectada debe:
 * - `publish`: publicarse de inmediato (embed con mención en el canal de
 *   reportes + tarjeta opcional en la galería del foro), como siempre.
 * - `queue`: acumularse en `pending_digest_events` y salir en el digest
 *   resumen sin menciones (franja nocturna America/Bogota, ventana
 *   anti-spotlight de un solo usuario activo, `alert_mode = quiet` o límite
 *   global del canal alcanzado).
 * - `drop`: descartarse limpiamente (`alert_mode = off`, cooldown por
 *   `(discord_id, trigger_type)` agotado o cupo de 24 h superado).
 *
 * Eventos MAYORES (`carry_mvp`: victoria como MVP/carry) omiten el cupo de
 * 24 h, el digest nocturno/anti-spotlight y el límite global del canal: son la
 * excepción positiva del sistema (siguen respetando `off` y el cooldown por
 * trigger). Todas las configuraciones viven en env (`ALERT_*`, opcionales con
 * defaults seguros); sin `.env` nuevo el sistema usa 8 h / 2 / 2 por 30 min /
 * 3 h / 00:00–07:00.
 *
 * Ninguna consulta de BD se asume confiable: cualquier fallo devuelve `drop`
 * (fail-safe, mismo criterio que el cooldown histórico de 1 h) y deja rastro
 * en los logs `[alerts]`.
 */

/**
 * Triggers considerados EVENTO MAYOR: publican de inmediato aunque estén
 * activos el cupo de 24 h, la franja nocturna, la ventana anti-spotlight o el
 * límite global del canal (solo `off` y el cooldown por trigger los frenan).
 */
export const MAJOR_TRIGGER_TYPES: readonly string[] = ['carry_mvp'];

/** ¿El trigger es un evento mayor (bypass de cupo/digest/límite global)? */
export function isMajorTrigger(triggerType: string): boolean {
  return MAJOR_TRIGGER_TYPES.includes(triggerType);
}

/**
 * ¿La hora actual de America/Bogota cae en la franja nocturna configurable
 * (`ALERT_NIGHT_START_HOUR`–`ALERT_NIGHT_END_HOUR`, default 00:00–07:00,
 * inicio inclusive / fin exclusivo)? Soporta rangos que cruzan medianoche.
 */
export function isAlertNightTime(config: AppConfig, nowMs: number): boolean {
  const hour = bogotaParts(new Date(nowMs)).hour;
  const start = config.alertNightStartHour;
  const end = config.alertNightEndHour;
  if (start === end) return false; // rango degenerado: nunca es de noche
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end; // cruza medianoche (p. ej. 22–6)
}

export type AlertDeliveryAction = 'publish' | 'queue' | 'drop';

export interface AlertDeliveryDecision {
  action: AlertDeliveryAction;
  /** Motivo legible para los logs `[alerts]`. */
  reason: string;
  /** El trigger es evento mayor (bypass de cupo/digest/límite global). */
  major: boolean;
}

export interface AlertDeliveryInput {
  discordId: string;
  triggerType: string;
  /** Preferencia del usuario (`linked_users.alert_mode`); default `normal`. */
  alertMode: UserAlertMode;
  nowMs?: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Evalúa la política anti-spam completa para una alerta detectada. Nunca
 * lanza: ante cualquier fallo de BD devuelve `drop` (fail-safe) con el motivo
 * en `reason`. Orden de evaluación:
 *
 * 1. `alert_mode = off` → drop.
 * 2. Cooldown por `(discord_id, trigger_type)` (publicadas + pendientes,
 *    default 8 h) → drop.
 * 3. Cupo de alertas comprometidas por usuario en 24 h (default 2; los eventos
 *    mayores lo omiten) → drop.
 * 4. `alert_mode = quiet` → queue (solo digest, sin menciones sueltas).
 * 5. Evento mayor (`carry_mvp`) → publish.
 * 6. Franja nocturna America/Bogota (default 00:00–07:00) → queue.
 * 7. Ventana anti-spotlight: ≤1 miembro vinculado con actividad de partida en
 *    las últimas `ALERT_ACTIVITY_WINDOW_HOURS` (default 3 h) → queue.
 * 8. Límite global del canal: ≥`ALERT_CHANNEL_LIMIT` (default 2) alertas
 *    publicadas en los últimos `ALERT_CHANNEL_WINDOW_MINUTES` (default 30) →
 *    queue (descarte limpio vía cola).
 * 9. Resto → publish.
 */
export async function evaluateAlertDelivery(
  context: BotContext,
  input: AlertDeliveryInput,
): Promise<AlertDeliveryDecision> {
  const { config, database } = context;
  const nowMs = input.nowMs ?? Date.now();
  const major = isMajorTrigger(input.triggerType);
  const decision = (action: AlertDeliveryAction, reason: string): AlertDeliveryDecision => ({
    action,
    reason,
    major,
  });

  // 1) Preferencia del usuario: `off` descarta limpiamente (ni cola ni digest).
  if (input.alertMode === 'off') return decision('drop', 'alert_mode=off');

  try {
    // 2) Cooldown configurable por (discord_id, trigger_type): cuenta alertas
    //    publicadas Y pendientes de digest (default 8 h).
    const cooldownMs = config.alertCooldownHours * HOUR_MS;
    if (await database.hasRecentAlertForTrigger(input.discordId, input.triggerType, cooldownMs)) {
      return decision(
        'drop',
        `cooldown de ${config.alertCooldownHours} h activo para (${input.discordId}, ${input.triggerType})`,
      );
    }

    // 3) Cupo de alertas públicas por usuario cada 24 h (default 2). Los
    //    eventos mayores (Carry MVP) lo omiten.
    if (!major && config.alertDailyQuota >= 0) {
      const committed = await database.countUserAlertsCommittedSince(input.discordId, DAY_MS);
      if (committed >= config.alertDailyQuota) {
        return decision(
          'drop',
          `cupo de 24 h agotado (${committed}/${config.alertDailyQuota} alertas)`,
        );
      }
    }

    // 4) `quiet`: nunca alertas sueltas con mención; todo va al digest.
    if (input.alertMode === 'quiet') return decision('queue', 'alert_mode=quiet (solo digest)');

    // 5) Evento mayor: publica de inmediato (bypass de digest y límite global).
    if (major) return decision('publish', 'evento mayor (Carry MVP)');

    // 6) Franja nocturna America/Bogota (default 00:00–07:00).
    if (isAlertNightTime(config, nowMs)) {
      return decision('queue', 'franja nocturna America/Bogota');
    }

    // 7) Anti-spotlight: ≤1 miembro vinculado con actividad en la ventana.
    const activitySinceMs = nowMs - config.alertActivityWindowHours * HOUR_MS;
    const activeUsers = await database.countActiveLinkedUsersSince(activitySinceMs);
    if (activeUsers <= 1) {
      return decision(
        'queue',
        `ventana anti-spotlight (${activeUsers} usuario activo en ${config.alertActivityWindowHours} h)`,
      );
    }

    // 8) Límite global del canal de reportes (default 2 mensajes/30 min):
    //    las alertas menores se encolan (descarte limpio vía digest).
    const windowMs = config.alertChannelWindowMinutes * 60_000;
    const recentMessages = await database.countPublishedAlertsSince(null, windowMs);
    if (recentMessages >= config.alertChannelLimit) {
      return decision(
        'queue',
        `límite global del canal (${recentMessages}/${config.alertChannelLimit} en ${config.alertChannelWindowMinutes} min)`,
      );
    }

    // 9) Sin restricción: publica de inmediato.
    return decision('publish', 'política anti-spam superada');
  } catch (error) {
    // Fail-safe: ante cualquier fallo de BD la alerta se omite (mismo criterio
    // que el cooldown histórico de 1 h) y queda rastro en los logs.
    logger.warn('[alerts] fallo evaluando la política anti-spam; alerta omitida por seguridad', {
      discordId: input.discordId,
      triggerType: input.triggerType,
      error,
    });
    return decision('drop', 'fallo de BD al evaluar la política');
  }
}