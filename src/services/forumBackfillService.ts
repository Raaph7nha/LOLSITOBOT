import type { Client } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { AppConfig } from '../config/env.js';
import type { BotDatabase, RoastBackfillRow } from '../db/database.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import {
  forumCardMetaForTrigger,
  TRIGGER_META,
  triggerEmoji,
} from './roastService.js';
import type { DdragonService } from './ddragonService.js';
import { publishCardToForumGallery } from './forumGalleryService.js';
import {
  buildForumStatFields,
  buildForumThreadName,
  stripForumMentions,
  type ForumCardStats,
} from './forumCardFormatter.js';
import {
  dataDragonSplashUrl,
  normalizeChampionSplashKey,
  roastBannerHash,
} from './roastImageService.js';

/**
 * Backfill ÚNICO e idempotente del historial de LOLSITO hacia el Canal de
 * Foro en modo galería (`FORUM_GALLERY_CHANNEL_ID`).
 *
 * Lee de Neon los registros históricos de `ai_roast_logs` aún sin
 * `forum_thread_id` (`WHERE forum_thread_id IS NULL ORDER BY created_at ASC`,
 * `limit` opcional con default 30), los publica en el foro como hilos con
 * portada y los marca con su `forum_thread_id` tras cada creación exitosa.
 * Re-ejecutar la migración nunca duplica: los registros ya migrados quedan
 * fuera de la consulta.
 *
 * Cada hilo se crea con `forum.threads.create({ name, message: { embeds,
 * allowedMentions }, appliedTags })` con el mismo formateador que las
 * publicaciones nuevas (`forumCardFormatter`):
 * - título identificable `<emoji> <RiotId> · <Campeón>` (recorte limpio a 100
 *   caracteres; los registros históricos no guardan KDA/cola/racha, así que
 *   el segmento central se omite),
 * - embed con el copy histórico de IA (las menciones `<@id>` se sustituyen por
 *   `GameName#TAG`; los registros sin `content` llevan un texto de respaldo),
 *   y fields en línea `Invocador`/`Campeón` cuando existen,
 * - portada con la `secure_url` de Cloudinary cacheada en `event_banners`
 *   (clave `roast:{campeon}:{trigger}`) o fallback a splash de Data Dragon,
 * - etiqueta auto-asignada (`Carry`, `Derrotas`, `Roast`) si existe en el
 *   foro, y
 * - `allowedMentions: { parse: [] }`: el historial NO vuelve a pinguear a
 *   nadie. El footer conserva la marca `LOLSITO` (sin leyendas de backfill).
 *
 * Entre hilo y hilo hay una pausa segura de `3000 ms` para respetar los rate
 * limits de Discord. Lo consumen el comando admin `/migrar-galeria` y el CLI
 * `npm run backfill:forum`. Nunca lanza: cada fila se procesa de forma
 * independiente y los fallos quedan para el próximo intento.
 */

/** Pausa segura entre hilos durante el backfill (ms) — rate limits de Discord. */
export const BACKFILL_PAUSE_MS = 3_000;

/** Registros migrados por defecto en cada ejecución del backfill. */
export const BACKFILL_DEFAULT_LIMIT = 30;

/** Dependencias mínimas del backfill (BotContext las satisface entero). */
export interface ForumBackfillContext {
  client: Client;
  config: AppConfig;
  database: BotDatabase;
  ddragon: DdragonService;
}

export interface ForumBackfillOptions {
  /** Máximo de registros a migrar en esta ejecución (default 30). */
  limit?: number;
  /** Pausa entre hilos en ms (default 3000). */
  pauseMs?: number;
}

export interface ForumBackfillSummary {
  /** ¿Está configurado FORUM_GALLERY_CHANNEL_ID? */
  forumConfigured: boolean;
  /** Registros leidos de Neon en esta ejecución. */
  scanned: number;
  /** Hilos creados y marcados con forum_thread_id. */
  published: number;
  /** Fallos de esta ejecución (quedan pendientes para el próximo intento). */
  failed: number;
  /** Registros históricos que aún esperan migración. */
  remaining: number;
}

/**
 * Portada del registro histórico: `secure_url` de Cloudinary cacheada en
 * `event_banners` (clave `roast:{campeon}:{trigger}` del pipeline original) o,
 * si no existe, splash oficial de Data Dragon del campeón. Nunca lanza.
 */
async function resolveBackfillImageUrl(
  ctx: ForumBackfillContext,
  championName: string | null,
  triggerType: string,
): Promise<string | null> {
  if (!championName) return null;

  try {
    const cached = await ctx.database.getEventBannerByHash(
      roastBannerHash(championName, triggerType),
    );
    if (cached?.secureUrl) return cached.secureUrl;
  } catch (error) {
    logger.debug('[backfill] caché event_banners no disponible; probando Data Dragon', { error });
  }

  try {
    const champion = await ctx.ddragon.findChampion(championName);
    if (champion) return dataDragonSplashUrl(champion.id);
    return dataDragonSplashUrl(normalizeChampionSplashKey(championName));
  } catch (error) {
    logger.debug('[backfill] Data Dragon no disponible; hilo sin portada', { error });
    return null;
  }
}

/**
 * Ejecuta el backfill idempotente: migra hasta `limit` registros históricos
 * sin `forum_thread_id` (orden cronológico) al foro de galería con pausa de
 * 3 s entre hilos. Nunca lanza: devuelve el resumen con publicados/fallos/
 * pendientes. Sin `FORUM_GALLERY_CHANNEL_ID` configurado no hace nada.
 */
export async function runForumGalleryBackfill(
  ctx: ForumBackfillContext,
  options: ForumBackfillOptions = {},
): Promise<ForumBackfillSummary> {
  const limit = options.limit ?? BACKFILL_DEFAULT_LIMIT;
  const pauseMs = options.pauseMs ?? BACKFILL_PAUSE_MS;
  const summary: ForumBackfillSummary = {
    forumConfigured: ctx.config.forumGalleryChannelId !== null,
    scanned: 0,
    published: 0,
    failed: 0,
    remaining: 0,
  };

  if (!summary.forumConfigured) {
    logger.warn(
      '[backfill] FORUM_GALLERY_CHANNEL_ID no está configurado; no hay destino de foro para la migración',
    );
    return summary;
  }

  const rows = await ctx.database.listRoastsForForumBackfill(limit);
  summary.scanned = rows.length;
  if (rows.length === 0) {
    summary.remaining = await ctx.database.countRoastsWithoutForumThread().catch(() => 0);
    logger.info('[backfill] no hay registros históricos pendientes de migrar', { remaining: summary.remaining });
    return summary;
  }

  logger.info('[backfill] migrando historial de ai_roast_logs al foro de galería', {
    scanned: rows.length,
    limit,
    pauseMs,
  });

  for (let index = 0; index < rows.length; index += 1) {
    const row: RoastBackfillRow = rows[index] as RoastBackfillRow;
    const meta = forumCardMetaForTrigger(row.triggerType);
    const displayName = row.displayName || 'Jugador';
    const text = row.content?.trim()
      ? stripForumMentions(row.content, displayName)
      : `Comentario LOLSITO · ${meta.name}${row.championName ? ` · ${row.championName}` : ''}`;
    const imageUrl = await resolveBackfillImageUrl(ctx, row.championName, row.triggerType);
    const color =
      (TRIGGER_META as Record<string, { title: string; color: number }>)[row.triggerType]
        ?.color ?? COLORS.brand;

    // Identidad disponible en el registro histórico: invocador + campeón
    // (KDA/cola/racha no se guardaron en `ai_roast_logs`; se omiten).
    const stats: ForumCardStats = {
      displayName,
      championName: row.championName,
      kda: null,
      queueLp: null,
      streak: null,
    };

    const result = await publishCardToForumGallery(ctx.client, ctx.config.forumGalleryChannelId, {
      name: buildForumThreadName(triggerEmoji(row.triggerType), stats, '🎯 Comentario LOLSITO'),
      text: truncate(text, 4000),
      imageUrl,
      color,
      tag: meta.tag,
      fields: buildForumStatFields(stats),
      footer: 'LOLSITO',
      allowedMentions: { parse: [] },
    });

    if (result.published && result.threadId) {
      try {
        await ctx.database.setRoastForumThreadId(row.id, result.threadId);
        summary.published += 1;
        logger.info('[backfill] registro histórico publicado en el foro', {
          roastId: row.id,
          threadId: result.threadId,
          triggerType: row.triggerType,
        });
      } catch (error) {
        summary.failed += 1;
        logger.error(
          '[backfill] el hilo se creó pero falló guardar forum_thread_id (se reintentará)',
          { roastId: row.id, threadId: result.threadId, error },
        );
      }
    } else {
      summary.failed += 1;
      logger.warn('[backfill] no se pudo publicar el registro histórico (queda pendiente)', {
        roastId: row.id,
        skippedReason: result.skippedReason,
      });
    }

    // Pausa segura entre hilos (rate limits de Discord); innecesaria tras el último.
    if (index < rows.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }

  summary.remaining = await ctx.database.countRoastsWithoutForumThread().catch(() => 0);
  logger.info('[backfill] ejecución finalizada', {
    scanned: summary.scanned,
    published: summary.published,
    failed: summary.failed,
    remaining: summary.remaining,
  });
  return summary;
}