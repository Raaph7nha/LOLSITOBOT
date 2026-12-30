import { EmbedBuilder } from 'discord.js';
import { COLORS, REPORTES_LOLSITO_CHANNEL_ID } from '../config/constants.js';
import type { PendingDigestEvent } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { isAlertNightTime } from './alertPolicyService.js';
import { publishCardToForumGallery } from './forumGalleryService.js';
import {
  buildDigestThreadName,
  stripForumMentions,
} from './forumCardFormatter.js';
import type { RoastContext } from './roastService.js';

/**
 * Digest anti-spotlight/nocturno de las alertas automáticas de LOLSITO.
 *
 * Cuando la política anti-spam (`alertPolicyService`) retiene una alerta
 * menor —franja nocturna America/Bogota (default 00:00–07:00), ventana
 * anti-spotlight de un solo usuario activo (default 3 h), `alert_mode = quiet`
 * o límite global del canal— el evento se acumula en `pending_digest_events`
 * en lugar de publicarse con mención suelta. Este servicio lo publica como UN
 * único mensaje resumen SIN menciones crudas (`GameName#TAG` en texto plano)
 * cuando:
 *
 * - hay ≥2 jugadores con eventos pendientes (disparo inmediato al encolar),
 * - hay ≥2 jugadores activos en la ventana anti-spotlight durante la noche,
 * - se sale de la franja nocturna (el scheduler lo revisa cada minuto), o
 * - el evento pendiente más antiguo supera la ventana del canal (no deja
 *   estancar la cola de día).
 *
 * Destino PRINCIPAL del digest: el Canal de Foro en modo galería
 * (`FORUM_GALLERY_CHANNEL_ID`, hilo con la etiqueta `Digest`). El canal de
 * alertas/reportes (`REPORTES_LOLSITO_CHANNEL_ID` = `1583450880940965999`)
 * queda como destino único mientras el foro no esté
 * configurado o como fallback de emergencia si el foro falla. Tras un envío
 * exitoso cada evento se marca publicado y se registra en `ai_roast_logs`
 * (cooldown + muro de posts del portal web: los datos del portal siguen
 * intactos, ahora con su `forum_thread_id`). Ninguna función lanza.
 */

/** Máximo de eventos pendientes incluidos en un solo digest. */
const MAX_DIGEST_EVENTS = 25;

/** Límite seguro de la descripción del embed (Discord: 4096). */
const MAX_DESCRIPTION_CHARS = 3_900;

/** Truncate del texto de cada evento dentro del digest. */
const ENTRY_TEXT_MAX = 200;

const HOUR_MS = 3_600_000;

/** Motivo del disparo del digest (solo diagnóstico en logs). */
export type DigestReason = 'multi-user' | 'night-end' | 'stale';

/** Etiquetas cortas por trigger para el digest (evita importar roastService). */
const DIGEST_TRIGGER_LABELS: Record<string, string> = {
  carry_mvp: 'Carry MVP',
  rough_game: 'Partida difícil',
  lose_streak: 'Racha de derrotas',
  late_night: 'Madrugada',
  solo_grind: 'SoloQ',
  partida_reciente: 'Última partida',
};

/** Guard de concurrencia: un solo digest en vuelo por proceso (Render = 1). */
let digestInFlight = false;

/**
 * Encola una alerta menor retenida por la política anti-spam y, si ya hay ≥2
 * jugadores con eventos pendientes, publica el digest de inmediato. Nunca
 * lanza: el fallo se loguea y la alerta queda pendiente de reintento.
 *
 * `statsText` guarda las estadísticas clave compactas del evento (KDA, cola,
 * racha) para que el digest muestre nombre del invocador + stats + comentario.
 */
export async function queueDigestEvent(
  context: BotContext,
  trigger: RoastContext,
  text: string,
  displayName: string,
  statsText: string | null = null,
): Promise<void> {
  try {
    await context.database.insertPendingDigestEvent({
      discordId: trigger.discordId,
      triggerType: trigger.triggerType,
      championName: trigger.championName,
      matchId: trigger.matchId,
      content: text,
      displayName,
      statsText,
    });
    logger.info('[digest] alerta encolada para el digest anti-spotlight', {
      discordId: trigger.discordId,
      triggerType: trigger.triggerType,
      displayName,
    });

    const distinctUsers = await context.database.countPendingDigestDistinctUsers();
    if (distinctUsers >= 2) {
      await publishDigest(context, 'multi-user');
    }
  } catch (error) {
    logger.error('[digest] falló el encolado de la alerta (se reintentará el digest)', {
      discordId: trigger.discordId,
      triggerType: trigger.triggerType,
      error,
    });
  }
}

/**
 * Publica el digest resumen de los eventos pendientes (máximo
 * `MAX_DIGEST_EVENTS`, sin menciones) en el foro de galería (destino
 * principal, etiqueta `Digest`) o, si el foro no está configurado/falló, en
 * `#reportes-lolsito` (fallback de emergencia). Nunca lanza: si ambos
 * destinos fallan, los eventos quedan pendientes y el próximo barrido
 * reintenta. Devuelve true si el digest se publicó.
 */
export async function publishDigest(context: BotContext, reason: DigestReason): Promise<boolean> {
  if (digestInFlight) return false;
  digestInFlight = true;
  try {
    const events = await context.database.listPendingDigestEvents(MAX_DIGEST_EVENTS);
    if (events.length === 0) return false;

    const nowMs = Date.now();
    const night = isAlertNightTime(context.config, nowMs);
    const color = night ? COLORS.purple : COLORS.info;
    const title = night
      ? '🌙 Digest LOLSITO — resumen de la madrugada'
      : '📋 Digest LOLSITO — resumen de actividad';

    // Construye las entradas hasta llenar la descripción del embed (siempre
    // incluye al menos la primera; el resto se pospone al próximo digest).
    // Cada línea lleva nombre del invocador, campeón, estadísticas clave y el
    // comentario completo (sin menciones crudas).
    const included: PendingDigestEvent[] = [];
    const blocks: string[] = [];
    let descriptionLength = 0;
    for (const event of events) {
      const label = DIGEST_TRIGGER_LABELS[event.triggerType] ?? event.triggerType;
      const cleanText = stripForumMentions(event.content, event.displayName);
      const statsPart = event.statsText ? ` · ${event.statsText}` : '';
      const block =
        `**${event.displayName}** · ${event.championName ?? 'Campeón'}${statsPart} · ${label}\n` +
        `> ${truncate(cleanText, ENTRY_TEXT_MAX)}\n\n`;
      if (included.length > 0 && descriptionLength + block.length > MAX_DESCRIPTION_CHARS) break;
      blocks.push(block);
      descriptionLength += block.length;
      included.push(event);
    }
    if (events.length > included.length) {
      blocks.push(`_+${events.length - included.length} eventos más en el próximo digest_`);
    }

    // Título identificable del hilo: conteos de eventos e invocadores
    // (nunca un título genérico repetido entre digest).
    const summonerCount = new Set(included.map((event) => event.displayName)).size;
    const threadName = buildDigestThreadName(night, included.length, summonerCount);

    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(title)
      .setDescription(blocks.join(''))
      .setFooter({
        text: 'LOLSITO · digest anti-spotlight sin menciones',
      })
      .setTimestamp();

    // 1) Destino PRINCIPAL (cuando está configurado): hilo del foro de
    //    galería con la etiqueta `Digest` (auto-asignada por nombre si
    //    existe). Sin pings: el digest nunca menciona a nadie.
    let sent = false;
    let digestThreadId: string | null = null;
    const forumResult = await publishCardToForumGallery(
      context.client,
      context.config.forumGalleryChannelId,
      {
        name: threadName,
        text: blocks.join(''),
        imageUrl: null,
        color,
        tag: 'Digest',
        footer: 'LOLSITO · digest anti-spotlight',
        allowedMentions: { parse: [] },
      },
    );
    if (forumResult.published) {
      sent = true;
      digestThreadId = forumResult.threadId;
    } else if (context.config.forumGalleryChannelId !== null) {
      logger.warn(
        '[digest] el foro de galería no está disponible; fallback del digest a #reportes-lolsito',
        { skippedReason: forumResult.skippedReason },
      );
    }

    // 2) #reportes-lolsito: destino único mientras no haya foro configurado o
    //    FALLBACK DE EMERGENCIA si el foro falló. Un solo mensaje, sin pings.
    if (!sent) {
      try {
        const channel = await context.client.channels.fetch(REPORTES_LOLSITO_CHANNEL_ID);
        if (!channel || !channel.isSendable()) {
          logger.warn('[digest] el canal de reportes no existe o no admite mensajes', {
            channelId: REPORTES_LOLSITO_CHANNEL_ID,
          });
        } else {
          await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
          sent = true;
        }
      } catch (error) {
        logger.error('[digest] no se pudo publicar el digest en el canal de reportes', { error });
      }
    }
    if (!sent) return false; // los eventos quedan pendientes; reintento en el barrido

    // 3) Marca los eventos incluidos como publicados y regístralos en
    //    `ai_roast_logs` (cooldown + muro de posts del portal web, intactos).
    try {
      await context.database.markDigestEventsPublished(included.map((event) => event.id));
      for (const event of included) {
        await context.database
          .recordRoast({
            discordId: event.discordId,
            triggerType: event.triggerType,
            championName: event.championName,
            matchId: event.matchId,
            content: event.content,
            forumThreadId: digestThreadId,
          })
          .catch((error: unknown) =>
            logger.warn('[digest] falló el registro de un evento del digest', { error }),
          );
      }
    } catch (error) {
      // El digest ya se publicó; sin marca el próximo barrido lo repetiría.
      logger.warn('[digest] falló marcando/registrando los eventos del digest', { error });
    }

    logger.info('[digest] digest publicado', {
      reason,
      night,
      events: included.length,
      pendingLeft: events.length - included.length,
      destination: digestThreadId ? 'forum' : 'reportes-lolsito',
    });
    return true;
  } catch (error) {
    logger.error('[digest] falló la publicación del digest', { error });
    return false;
  } finally {
    digestInFlight = false;
  }
}

/**
 * Barrido del scheduler (cada minuto): publica el digest cuando toc.
 * - De noche: solo con ≥2 jugadores activos en la ventana anti-spotlight.
 * - De día: con ≥2 jugadores pendientes, o cuando el evento pendiente más
 *   antiguo supera la ventana del canal (sale de la franja nocturna o no deja
 *   estancar la cola). Nunca lanza.
 */
export async function runDigestSweep(context: BotContext): Promise<void> {
  const { database, config } = context;
  const pending = await database.countPendingDigestEvents();
  if (pending === 0) return;

  const nowMs = Date.now();

  if (isAlertNightTime(config, nowMs)) {
    // Franja nocturna: evita el spotlight; solo libera con ≥2 activos.
    const activitySinceMs = nowMs - config.alertActivityWindowHours * HOUR_MS;
    const activeUsers = await database.countActiveLinkedUsersSince(activitySinceMs);
    if (activeUsers >= 2) await publishDigest(context, 'multi-user');
    return;
  }

  // De día: ≥2 usuarios pendientes → digest inmediato.
  const distinctUsers = await database.countPendingDigestDistinctUsers();
  if (distinctUsers >= 2) {
    await publishDigest(context, 'multi-user');
    return;
  }

  // Sin multiusuario: si el pendiente más antiguo ya superó la ventana del
  // canal, publícalo (salida de la franja nocturna / cola de día no estancada).
  const oldest = (await database.listPendingDigestEvents(1))[0];
  if (!oldest) return;
  const oldestAgeMs = nowMs - Date.parse(oldest.createdAt);
  if (Number.isNaN(oldestAgeMs)) return;
  if (oldestAgeMs >= config.alertChannelWindowMinutes * 60_000) {
    const queuedAtNight = isAlertNightTime(config, Date.parse(oldest.createdAt));
    await publishDigest(context, queuedAtNight ? 'night-end' : 'stale');
  }
}
