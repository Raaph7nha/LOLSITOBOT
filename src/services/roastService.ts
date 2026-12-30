import {
  EmbedBuilder,
  type Message,
  type SendableChannels,
} from 'discord.js';
import {
  REPORTES_LOLSITO_CHANNEL_ID,
  COLORS,
  RANKED_QUEUE_IDS,
} from '../config/constants.js';
import type { LinkedUser, MatchPerformance, MatchReportPayload, MatchReportRow } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import type { MatchDetails } from '../types/riot.js';
import {
  calculateKda,
  formatDecimal,
  formatPercent,
  queueLabel,
} from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { computeStreak } from '../utils/streak.js';
import { bogotaParts, formatBogotaDateTime } from '../utils/time.js';
import { pickRandom } from '../utils/text.js';
import { evaluateAlertDelivery } from './alertPolicyService.js';
import { queueDigestEvent } from './digestService.js';
import {
  publishCardToForumGallery,
  type ForumGalleryTagName,
} from './forumGalleryService.js';
import {
  buildForumStatFields,
  buildForumStatsText,
  buildForumThreadName,
  EMPTY_FORUM_CARD_STATS,
  stripForumMentions,
  type ForumCardStats,
} from './forumCardFormatter.js';
import { buildFallbackImagePrompt, generateRoastContent } from './geminiService.js';
import { getRoastImage } from './roastImageService.js';

/**
 * Comentarios sarcásticos y de humor amistoso publicados en el canal de
 * reportes LOLSITO (`REPORTES_LOLSITO_CHANNEL_ID` = `1583450880940965999`),
 * disparados por situaciones REALES de la Riot
 * API detectadas en el ciclo de match tracking (`MatchWorker`):
 *
 * - `carry_mvp`: victoria como MVP/carry (KDA ≥ 5 con 10+ kills, o mayor daño
 *   del equipo).
 * - `rough_game`: derrota con 10+ muertes.
 * - `lose_streak`: 3+ derrotas seguidas.
 * - `late_night`: partida iniciada entre 02:00 y 05:00 (America/Bogota).
 * - `solo_grind`: 2+ partidas seguidas en SoloQ sin otro miembro vinculado del
 *   servidor (resumiendo si viene ganando o perdiendo).
 *
 * Cada publicación lleva cooldown estricto de 1 hora por persona y dedup por
 * `match_id` (tabla `ai_roast_logs`), texto con `GEMINI_TEXT_MODEL`
 * (default `gemini-3.5-flash-lite`; fallback local aleatorio ante fallos) e
 * imagen temática del campeón (caché → Cloudflare Workers AI → Data Dragon).
 * Destino PRINCIPAL: el Canal de Foro en modo galería configurado por
 * `FORUM_GALLERY_CHANNEL_ID` (`forum.threads.create` + etiqueta auto-asignada
 * + `forum_thread_id` guardado en `ai_roast_logs`). `#reportes-lolsito`
 * (canal de alertas/reportes, `1583450880940965999`) queda como FALLBACK DE
 * EMERGENCIA (foro no
 * configurado, inexistente o con fallo al crear el hilo) y como destino único
 * mientras el foro no esté configurado. #chat-ligoleyen queda libre para chat
 * normal y los demás canales fijos (Clash/Info/Chat/Voz) no se tocan.
 */

export type RoastTriggerType =
  | 'solo_grind'
  | 'carry_mvp'
  | 'lose_streak'
  | 'rough_game'
  | 'late_night'
  /**
   * Solo para el modo manual `/comentario`: ninguna situación extrema se
   * cumple y se arma un contexto general sobre la última partida jugada.
   */
  | 'partida_reciente';

/** Contexto completo de un roast ya detectado (listo para texto + imagen). */
export interface RoastContext {
  discordId: string;
  championName: string;
  championId: number | null;
  triggerType: RoastTriggerType;
  /** Partida que disparó el roast (null en triggers no ligados a una partida). */
  matchId: string | null;
  /** Lineas cortas de estadísticas para el embed. */
  statsLines: string[];
  /** Datos reales en prosa para el prompt de Gemini. */
  promptFacts: string;
  win: boolean;
}

export interface RoastDetectionInput {
  discordId: string;
  puuid: string;
  performance: MatchPerformance;
  match: MatchDetails;
  /** Puuids de todos los miembros vinculados del servidor. */
  linkedPuuids: ReadonlySet<string>;
  /** Historial del jugador (más reciente primero); incluye la partida actual. */
  history: readonly MatchReportRow[];
  championName: string;
}

export const TRIGGER_META: Record<RoastTriggerType, { title: string; color: number }> = {
  carry_mvp: { title: '🏆 Carry destacado', color: COLORS.gold },
  rough_game: { title: '💀 Partida para el recuerdo', color: COLORS.loss },
  lose_streak: { title: '📉 Racha de derrotas', color: COLORS.tilt },
  late_night: { title: '🌙 Madrugada en la Grieta', color: COLORS.purple },
  solo_grind: { title: '🎮 SoloQ sin rescate', color: COLORS.info },
  partida_reciente: { title: '🎯 Última partida', color: COLORS.brand },
};

/**
 * Título corto y llamativo + etiqueta de foro para la tarjeta visual de cada
 * trigger en el Canal de Foro en modo galería (`FORUM_GALLERY_CHANNEL_ID`).
 * La etiqueta se auto-asigna solo si el foro tiene una etiqueta con ese
 * nombre (`Carry`, `Derrotas`, `Clash`, `Roast`).
 */
const FORUM_CARD_META: Record<RoastTriggerType, { name: string; tag: ForumGalleryTagName }> = {
  carry_mvp: { name: '🏆 Carry MVP', tag: 'Carry' },
  rough_game: { name: '💀 Partida para el Recuerdo', tag: 'Derrotas' },
  lose_streak: { name: '📉 Racha de Derrotas', tag: 'Derrotas' },
  late_night: { name: '🌙 Madrugada en la Grieta', tag: 'Roast' },
  solo_grind: { name: '🎮 SoloQ sin Rescate', tag: 'Roast' },
  partida_reciente: { name: '🎯 Última Partida', tag: 'Roast' },
};

/** Título del post del foro en el modo manual `/comentario`. */
const MANUAL_FORUM_CARD_NAME = '🎯 /comentario';

/**
 * Metadatos de tarjeta del foro (título corto limpio + etiqueta) para un
 * trigger; los triggers desconocidos caen al genérico `Roast`. Lo reutilizan
 * `sendRoastMessage` y el backfill `/migrar-galeria`.
 */
export function forumCardMetaForTrigger(
  triggerType: string,
): { name: string; tag: ForumGalleryTagName } {
  const meta = (FORUM_CARD_META as Record<string, { name: string; tag: ForumGalleryTagName }>)[
    triggerType
  ];
  return meta ?? { name: '🎯 Comentario LOLSITO', tag: 'Roast' };
}

/** Emoji del trigger (primer token del título en `TRIGGER_META`); 🎯 genérico. */
export function triggerEmoji(triggerType: string): string {
  const meta = (TRIGGER_META as Record<string, { title: string }>)[triggerType];
  return meta?.title.split(' ')[0] || '🎯';
}

/**
 * Texto de racha del trigger (p. ej. `4 derrotas seguidas`, extraído de sus
 * estadísticas); null cuando el trigger no lleva racha.
 */
export function triggerStreakText(trigger: RoastContext): string | null {
  const line = trigger.statsLines.find((entry) => entry.includes('derrotas seguidas'));
  return line ? line.trim() : null;
}

/** Etiqueta legible por trigger (diagnóstico del `/comentario`). */
export const TRIGGER_LABELS: Record<RoastTriggerType, string> = {
  carry_mvp: 'carry_mvp (victoria como MVP/carry destacado)',
  rough_game: 'rough_game (derrota con 10+ muertes)',
  lose_streak: 'lose_streak (3+ derrotas seguidas)',
  late_night: 'late_night (partida iniciada 02:00–05:00 America/Bogota)',
  solo_grind: 'solo_grind (2+ SoloQ seguidas sin otro miembro vinculado)',
  partida_reciente: 'partida_reciente (contexto general de la última partida)',
};

/** Mayor daño a campeones del equipo del jugador (para el trigger `carry_mvp`). */
function teamMaxDamage(match: MatchDetails, puuid: string): number {
  const participant = match.info.participants.find((p) => p.puuid === puuid);
  if (!participant) return 0;
  return match.info.participants
    .filter((p) => p.teamId === participant.teamId)
    .reduce((max, p) => Math.max(max, p.totalDamageDealtToChampions), 0);
}

/**
 * Detecta el trigger de roast aplicable a una partida recién reportada.
 * Orden de prioridad (el primero que aplica gana): `carry_mvp` →
 * `rough_game` → `lose_streak` → `late_night` → `solo_grind`. Devuelve null si
 * ninguna situación real se cumple.
 */
export function detectRoastTrigger(input: RoastDetectionInput): RoastContext | null {
  const { performance } = input;
  const kda = calculateKda(performance.kills, performance.assists, performance.deaths);
  const kdaText = formatDecimal(kda);
  const damageShare =
    performance.teamDamage > 0 ? performance.damageToChampions / performance.teamDamage : 0;
  const scoreLine = `${performance.kills}/${performance.deaths}/${performance.assists} (${kdaText})`;

  const base: Omit<RoastContext, 'triggerType' | 'statsLines' | 'promptFacts'> = {
    discordId: input.discordId,
    championName: input.championName,
    championId: performance.championId,
    matchId: performance.matchId,
    win: performance.win,
  };

  // 1) carry_mvp: victoria como MVP/carry (KDA ≥ 5 con 10+ kills o daño máximo).
  if (performance.win) {
    const teamMax = teamMaxDamage(input.match, input.puuid);
    const isMvp =
      (kda >= 5 && performance.kills >= 10) ||
      (performance.damageToChampions > 0 && performance.damageToChampions >= teamMax);
    if (isMvp) {
      return {
        ...base,
        triggerType: 'carry_mvp',
        statsLines: [
          `KDA ${scoreLine}`,
          `${formatPercent(damageShare)} del daño del equipo`,
          performance.win ? 'Victoria' : 'Derrota',
        ],
        promptFacts: `terminó una partida como MVP/carry destacado: KDA ${scoreLine}, ${performance.kills} kills y ${formatPercent(damageShare)} del daño del equipo (victoria).`,
      };
    }
  }

  // 2) rough_game: derrota con 10+ muertes.
  if (!performance.win && performance.deaths >= 10) {
    return {
      ...base,
      triggerType: 'rough_game',
      statsLines: [`KDA ${scoreLine}`, `${performance.deaths} muertes`, 'Derrota'],
      promptFacts: `terminó una derrota con ${performance.deaths} muertes (KDA ${scoreLine}).`,
    };
  }

  // 3) lose_streak: 3 o más derrotas seguidas.
  const streak = computeStreak(input.history);
  if (streak?.kind === 'loss' && streak.count >= 3) {
    return {
      ...base,
      triggerType: 'lose_streak',
      statsLines: [
        `${streak.count} derrotas seguidas`,
        `Última partida: KDA ${scoreLine}`,
        'Derrota',
      ],
      promptFacts: `encadena ${streak.count} derrotas seguidas (última: KDA ${scoreLine}).`,
    };
  }

  // 4) late_night: partida iniciada entre 02:00 y 05:00 (America/Bogota).
  const startedAt = bogotaParts(new Date(performance.gameCreation));
  if (startedAt.hour >= 2 && startedAt.hour < 5) {
    const startedLabel = formatBogotaDateTime(performance.gameCreation);
    return {
      ...base,
      triggerType: 'late_night',
      statsLines: [
        `Partida iniciada: ${startedLabel} (hora Colombia)`,
        queueLabel(performance.queueId),
      ],
      promptFacts: `inició una partida a las ${String(startedAt.hour).padStart(2, '0')}:${String(startedAt.minute).padStart(2, '0')} de la madrugada (hora Colombia), en ${queueLabel(performance.queueId)}.`,
    };
  }

  // 5) solo_grind: 2+ partidas seguidas en SoloQ sin otro miembro vinculado.
  if (RANKED_QUEUE_IDS.includes(performance.queueId)) {
    const otherLinkedInMatch = input.match.info.participants.some(
      (p) => p.puuid !== input.puuid && input.linkedPuuids.has(p.puuid),
    );
    const previousSolo = input.history.find(
      (row) =>
        row.matchId !== performance.matchId &&
        row.queueId !== null &&
        RANKED_QUEUE_IDS.includes(row.queueId),
    );
    if (!otherLinkedInMatch && previousSolo) {
      const recent = input.history.slice(0, 3);
      const wins = recent.filter((row) => row.win === true).length;
      const losses = recent.filter((row) => row.win === false).length;
      return {
        ...base,
        triggerType: 'solo_grind',
        statsLines: [
          `Últimas ${recent.length} partidas: ${wins}V-${losses}D`,
          'SoloQ sin ningún otro miembro vinculado del servidor',
          queueLabel(performance.queueId),
        ],
        promptFacts: `lleva ${recent.length} partidas seguidas en SoloQ sin ningún otro miembro vinculado del servidor (balance reciente: ${wins} victorias y ${losses} derrotas); ${wins >= losses ? 'viene ganando' : 'viene perdiendo'}.`,
      };
    }
  }

  return null;
}

// ── Fallback local (sin GEMINI_API_KEY o ante fallos de Google AI Studio) ───

interface FallbackDetails {
  champion: string;
  kda: string;
  kills: number;
  deaths: number;
  assists: number;
  streakCount: number;
}

type FallbackTemplate = (details: FallbackDetails) => string;

const FALLBACK_ROASTS: Record<RoastTriggerType, readonly FallbackTemplate[]> = {
  carry_mvp: [
    (d) =>
      `Con un KDA de ${d.kda}, ${d.champion} se llevó la partida entera; el resto del equipo hizo de público. Esta noche alguien regala LP a gusto.`,
    (d) =>
      `${d.kills} bajas y ${d.assists} asistencias con ${d.champion}: hoy cargaste como si la Grieta fuera de alquiler. Respeto… y bastante envidia.`,
  ],
  rough_game: [
    (d) =>
      `${d.deaths} muertes con ${d.champion}: el cementerio de la Grieta ya tiene contrato firmado con tu cuenta. Mañana se compensa, ¿o no?`,
    (d) =>
      `KDA ${d.kda} y ${d.deaths} muertes. ${d.champion} jugó como si el enemigo le debiera dinero… y el nexo también.`,
  ],
  lose_streak: [
    (d) =>
      `${d.streakCount} derrotas seguidas. A este ritmo el matchmaking te va a pedir autógrafo; mañana resarcimos con ${d.champion}, ¿sí o sí?`,
    (d) =>
      `Racha de ${d.streakCount} con ${d.champion} incluído. El tilt ya tiene horario fijo; tómate un respiro antes de la siguiente.`,
  ],
  late_night: [
    (d) =>
      `¿A estas horas con ${d.champion}? O eres business o la Grieta se volvió tu casa. Los búhos tienen su premio… y su resaca de mañana.`,
    () =>
      `Madrugando en la Grieta: o el mercado laboral falló o alguien colecciona derrotas con estilo. Anda, dúo mañana y nos rescatas.`,
  ],
  solo_grind: [
    (d) =>
      `SoloQ en solitario con ${d.champion} y KDA ${d.kda}: el chat de LIGOLEYEN te rescata o, al menos, te juzga desde el confort. ¿Quién aparece?`,
    (d) =>
      `${d.kills}/${d.deaths}/${d.assists} en SoloQ sin un solo vinculado al lado. Modo huérfano activado con ${d.champion}; alguien mande squad.`,
  ],
  partida_reciente: [
    (d) =>
      `${d.champion} con KDA ${d.kda} y la última partida fresh fresh: ni héroe ni villano, pero el chat necesita su dosis de sarcasmo igual.`,
    (d) =>
      `Última partida con ${d.champion}: ${d.kills}/${d.deaths}/${d.assists}. Lo normal, hasta que el sarcasmo lo convierta en leyenda.`,
  ],
};

/** Frase sarcástica local (fallback aleatorio) para un trigger detectado. */
export function buildFallbackRoastText(trigger: RoastContext, performance: MatchPerformance): string {
  const streak = trigger.statsLines.find((line) => line.includes('derrotas seguidas'));
  const streakCount = streak ? Number(streak.split(' ')[0]) || 0 : 0;
  const template = pickRandom(FALLBACK_ROASTS[trigger.triggerType]);
  return template({
    champion: trigger.championName,
    kda: formatDecimal(calculateKda(performance.kills, performance.assists, performance.deaths)),
    kills: performance.kills,
    deaths: performance.deaths,
    assists: performance.assists,
    streakCount,
  });
}

/**
 * Contexto general sobre la última partida jugada (campeón, KDA,
 * victoria/derrota, daño y farmeo) para el modo manual `/comentario` cuando
 * ninguna situación extrema se cumple.
 */
export function buildGeneralRoastContext(
  discordId: string,
  performance: MatchPerformance,
  championName: string,
): RoastContext {
  const kda = calculateKda(performance.kills, performance.assists, performance.deaths);
  const kdaText = formatDecimal(kda);
  const damageShare =
    performance.teamDamage > 0 ? performance.damageToChampions / performance.teamDamage : 0;
  return {
    discordId,
    championName,
    championId: performance.championId,
    triggerType: 'partida_reciente',
    matchId: performance.matchId,
    statsLines: [
      `KDA ${performance.kills}/${performance.deaths}/${performance.assists} (${kdaText})`,
      `${formatPercent(damageShare)} del daño del equipo · ${performance.cs} de farmeo`,
      performance.win ? 'Victoria' : 'Derrota',
      queueLabel(performance.queueId),
    ],
    promptFacts: `última partida jugada: campeón ${championName}, KDA ${performance.kills}/${performance.deaths}/${performance.assists} (${kdaText}), ${performance.win ? 'victoria' : 'derrota'}, ${formatPercent(damageShare)} del daño del equipo y ${performance.cs} de farmeo en ${queueLabel(performance.queueId)}.`,
    win: performance.win,
  };
}

// ── Publicación en el canal de reportes LOLSITO ─────────────────────────────

/** Fetch del canal de reportes LOLSITO; null si no existe o no es sendable. */
async function fetchRoastChannel(context: BotContext): Promise<SendableChannels | null> {
  try {
    const channel = await context.client.channels.fetch(REPORTES_LOLSITO_CHANNEL_ID);
    if (!channel || !channel.isSendable()) {
      logger.warn('[roast] el canal de reportes no existe o no admite mensajes', {
        channelId: REPORTES_LOLSITO_CHANNEL_ID,
      });
      return null;
    }
    return channel;
  } catch (error) {
    logger.error('[roast] no se pudo acceder al canal de reportes', {
      channelId: REPORTES_LOLSITO_CHANNEL_ID,
      error,
    });
    return null;
  }
}

/** Resultado del envío de una tarjeta: foro (principal) o canal (fallback). */
export interface RoastSendResult {
  /** Mensaje publicado en #reportes-lolsito; null cuando el foro fue el destino. */
  message: Message | null;
  /** URL final de la imagen (Cloudinary o Data Dragon). */
  imageUrl: string;
  /** Origen de la imagen. */
  source: 'cache' | 'cloudflare' | 'datadragon';
  /** Post creado en la galería del foro (destino principal); null si se usó el canal. */
  forum: { threadId: string; threadUrl: string; tagName: string | null } | null;
}

/**
 * Publica la tarjeta visual de la alerta (comentario + estadísticas breves +
 * imagen del campeón) en el Canal de Foro en modo galería configurado por
 * `FORUM_GALLERY_CHANNEL_ID` (destino PRINCIPAL: `forum.threads.create` con
 * título corto y limpio sin menciones crudas, embed con el texto de IA,
 * portada con la `secure_url` de Cloudinary o Data Dragon, etiqueta
 * auto-asignada y mención controlada del jugador vía `allowedMentions`).
 *
 * `#reportes-lolsito` solo se usa cuando el foro NO está configurado (destino
 * único histórico) o como FALLBACK DE EMERGENCIA si el foro no existe, no es
 * `ChannelType.GuildForum` o falla la creación del hilo. NO registra el roast
 * en `ai_roast_logs`: lo usan tanto el flujo automático (que después registra
 * el cooldown y el `forum_thread_id`) como el modo manual `/comentario` (que
 * omite el registro a propósito para permitir pruebas seguidas). Nunca
 * lanza: devuelve null solo si ningún destino quedó disponible.
 */
export async function sendRoastMessage(
  context: BotContext,
  trigger: RoastContext,
  text: string,
  imagePrompt?: string | null,
  options: { forumManual?: boolean; stats?: ForumCardStats | null } = {},
): Promise<RoastSendResult | null> {
  const forumEnabled = context.config.forumGalleryChannelId !== null;

  // Sin foro configurado se resuelve el canal histórico desde el inicio
  // (comportamiento intacto); con foro configurado el canal solo se consulta
  // como fallback de emergencia si el hilo no puede crearse.
  let channel: SendableChannels | null = null;
  if (!forumEnabled) {
    channel = await fetchRoastChannel(context);
    if (!channel) return null;
  }

  // Imagen temática del campeón: caché → Cloudflare Workers AI (con el
  // `imagePrompt` enriquecido por Gemini si existe) → Data Dragon.
  const image = await getRoastImage({
    championName: trigger.championName,
    championId: trigger.championId,
    triggerType: trigger.triggerType,
    win: trigger.win,
    contextHint: trigger.promptFacts,
    imagePrompt: imagePrompt ?? null,
    ddragon: context.ddragon,
    cache: context.database,
  });

  const meta = TRIGGER_META[trigger.triggerType];
  let message: Message | null = null;
  let forum: RoastSendResult['forum'] = null;

  // 1) Destino PRINCIPAL (cuando está configurado): tarjeta visual como post
  //    del Canal de Foro en modo galería — título corto y limpio (sin
  //    menciones crudas), embed con el texto de `gemini-3.5-flash-lite`,
  //    portada con la `secure_url` de Cloudinary (o Data Dragon), etiqueta
  //    auto-asignada por nombre y mención controlada del jugador.
  if (forumEnabled) {
    const forumMeta = forumCardMetaForTrigger(trigger.triggerType);
    const stats = options.stats ?? EMPTY_FORUM_CARD_STATS;
    const forumResult = await publishCardToForumGallery(
      context.client,
      context.config.forumGalleryChannelId,
      {
        // Título identificable: `<emoji> <RiotId> · <KDA o Racha/LP> <Campeón>`
        // (recorte limpio a 100 chars; genérico solo como último recurso).
        name: buildForumThreadName(
          triggerEmoji(trigger.triggerType),
          stats,
          options.forumManual ? MANUAL_FORUM_CARD_NAME : forumMeta.name,
        ),
        // Comentario completo de `gemini-3.5-flash-lite` SIN menciones
        // crudas: `<@id>` → nombre visible del invocador.
        text: stripForumMentions(text, stats.displayName),
        imageUrl: image.imageUrl,
        color: meta.color,
        tag: forumMeta.tag,
        fields: [
          ...buildForumStatFields(stats),
          {
            name: '📊 Datos de la partida',
            value: trigger.statsLines.join('\n'),
            inline: false,
          },
        ],
        footer: 'LOLSITO',
        allowedMentions: { users: [trigger.discordId] },
      },
    );
    if (forumResult.published) {
      forum = {
        threadId: forumResult.threadId as string,
        threadUrl: forumResult.threadUrl as string,
        tagName: forumResult.appliedTagName,
      };
    } else {
      logger.warn(
        '[roast] el foro de galería no está disponible; fallback de emergencia a #reportes-lolsito',
        { skippedReason: forumResult.skippedReason, triggerType: trigger.triggerType },
      );
    }
  }

  // 2) #reportes-lolsito: destino único mientras no haya foro configurado, o
  //    FALLBACK DE EMERGENCIA si el foro falló (nunca lanza).
  if (!forum) {
    if (!channel) channel = await fetchRoastChannel(context);
    if (channel) {
      const embed = new EmbedBuilder()
        .setColor(meta.color)
        .setTitle(meta.title)
        .setDescription(text)
        .addFields({
          name: '📊 Datos de la partida',
          value: trigger.statsLines.join('\n'),
          inline: false,
        })
        .setImage(image.imageUrl)
        .setTimestamp();

      try {
        message = await channel.send({
          content: `<@${trigger.discordId}>`,
          embeds: [embed],
          allowedMentions: { users: [trigger.discordId] },
        });
      } catch (error) {
        logger.error('[roast] no se pudo publicar el comentario en el canal de reportes', {
          discordId: trigger.discordId,
          triggerType: trigger.triggerType,
          error,
        });
      }
    }
  }

  if (!message && !forum) return null;
  return {
    message,
    imageUrl: image.imageUrl,
    source: image.source,
    forum,
  };
}

/**
 * Publica la tarjeta (foro principal / canal de fallback) y, solo tras un
 * envío exitoso, registra el roast en `ai_roast_logs` (cooldown estricto de
 * 1 hora por persona, dedup por `match_id` y el `forum_thread_id` del hilo
 * creado en la galería). Nunca lanza.
 */
export async function publishRoast(
  context: BotContext,
  trigger: RoastContext,
  text: string,
  imagePrompt?: string | null,
  forumStats?: ForumCardStats | null,
): Promise<boolean> {
  const sent = await sendRoastMessage(context, trigger, text, imagePrompt ?? null, {
    stats: forumStats,
  });
  if (!sent) return false;

  try {
    await context.database.recordRoast({
      discordId: trigger.discordId,
      triggerType: trigger.triggerType,
      championName: trigger.championName,
      matchId: trigger.matchId,
      // El copy publicado queda guardado para el muro de posts del portal web.
      content: text,
      // Enlace al hilo del foro de galería cuando el foro fue el destino.
      forumThreadId: sent.forum?.threadId ?? null,
    });
    logger.info('[roast] comentario publicado', {
      discordId: trigger.discordId,
      triggerType: trigger.triggerType,
      champion: trigger.championName,
      imageSource: sent.source,
      destination: sent.forum ? 'forum' : 'reportes-lolsito',
      forumThreadId: sent.forum?.threadId ?? null,
    });
  } catch (error) {
    // Sin registro el cooldown no se aplica, pero el comentario ya se publicó.
    logger.warn('[roast] falló el registro del cooldown en ai_roast_logs', { error });
  }
  return true;
}

/**
 * Orquestador completo para una partida recién reportada: cooldown estricto de
 * 1 hora por persona + dedup por `match_id`, detección del trigger real,
 * política anti-spam (`alertPolicyService`: `alert_mode`, cooldown por
 * trigger, cupo de 24 h, digest nocturno/anti-spotlight y límite global del
 * canal), texto con `GEMINI_TEXT_MODEL` (fallback local) e imagen del campeón.
 * Las alertas menores retenidas se encolan en `pending_digest_events`
 * (`digestService`) en lugar de publicarse con mención suelta. Nunca lanza:
 * cualquier fallo queda logueado y el ciclo del worker continúa.
 */
export async function maybeRoastPendingMatch(
  context: BotContext,
  item: { user: LinkedUser; payload: MatchReportPayload },
  match: MatchDetails,
  linkedPuuids: ReadonlySet<string>,
): Promise<void> {
  const { database } = context;
  const discordId = item.user.discordId;

  // 1) Cooldown estricto: ningún comentario para esta persona en la última hora.
  try {
    if (await database.hasRecentRoast(discordId)) {
      logger.debug('[roast] cooldown de 1 h activo; se omite el comentario', { discordId });
      return;
    }
  } catch (error) {
    logger.warn('[roast] fallo comprobando el cooldown (se omite por seguridad)', {
      discordId,
      error,
    });
    return;
  }

  // 2) Dedup por partida: esta match_id nunca se comenta dos veces.
  const matchId = item.payload.matchId;
  if (matchId) {
    try {
      if (await database.hasMatchIdRoasted(matchId)) {
        logger.debug('[roast] la partida ya fue comentada antes', { discordId, matchId });
        return;
      }
    } catch (error) {
      logger.warn('[roast] fallo comprobando el dedup de la partida', { discordId, matchId, error });
      return;
    }
  }

  // 3) Detección del trigger real (Riot API) + campeón del catálogo local.
  const history = await database.listMatchHistory(item.user.puuid, 20).catch(() => []);
  const catalog = await context.ddragon.getChampionCatalog().catch(() => null);
  const champion = catalog?.byKey.get(item.payload.championId) ?? null;
  const championName = champion?.name ?? `Campeón #${item.payload.championId}`;

  const trigger = detectRoastTrigger({
    discordId,
    puuid: item.user.puuid,
    performance: item.payload,
    match,
    linkedPuuids,
    history,
    championName,
  });
  if (!trigger) return;

  // 4) Política anti-spam ANTES de gastar la llamada a Gemini: `alert_mode`
  //    (off/quiet), cooldown por (discord_id, trigger_type), cupo de 24 h,
  //    franja nocturna/ventana anti-spotlight y límite global del canal.
  //    `drop` = descarte limpio; `queue` = acumular en pending_digest_events.
  const delivery = await evaluateAlertDelivery(context, {
    discordId,
    triggerType: trigger.triggerType,
    alertMode: item.user.alertMode,
  });
  if (delivery.action === 'drop') {
    logger.info('[alerts] alerta omitida por la política anti-spam', {
      discordId,
      triggerType: trigger.triggerType,
      reason: delivery.reason,
    });
    return;
  }

  // 5) Texto + imagePrompt en UNA sola llamada estructurada a GEMINI_TEXT_MODEL
  //    (default gemini-3.5-flash-lite): `{ roast, imagePrompt }`. El imagePrompt
  //    (inglés, 35–55 palabras) se dirige con la descripción OFICIAL del
  //    campeón (Data Dragon). El texto usa el fallback local aleatorio y el
  //    imagePrompt el respaldo determinístico enriquecido si Gemini no responde.
  const descripcionOficial = await context.ddragon
    .getChampionOfficialDescription(item.payload.championId)
    .catch(() => null);
  const geminiContent = await generateRoastContent(context.config, {
    discordId,
    championName,
    triggerType: trigger.triggerType,
    facts: trigger.promptFacts,
    officialDescription: descripcionOficial,
  });
  const text = geminiContent?.roast ?? buildFallbackRoastText(trigger, item.payload);
  // Guardrail de dirección de arte: si Gemini no respondió en absoluto, el
  // imagePrompt determinístico enriquecido (con descripción oficial) viaja al
  // renderizador de Cloudflare Workers AI en lugar del prompt local genérico.
  const imagePrompt =
    geminiContent?.imagePrompt ?? buildFallbackImagePrompt(championName, descripcionOficial);

  // 6) Identidad + estadísticas clave para el formateador del foro
  //    (`forumCardFormatter`): título `<emoji> <RiotId> · <KDA o Racha/LP>
  //    <Campeón>` y fields en línea (Invocador, Campeón, KDA, Cola / LP,
  //    Racha) con los datos reales del payload de la partida.
  const forumStats: ForumCardStats = {
    displayName: item.payload.riotId || `${item.user.gameName}#${item.user.tagLine}`,
    championName,
    kda: `${item.payload.kills}/${item.payload.deaths}/${item.payload.assists}`,
    queueLp: queueLabel(item.payload.queueId),
    streak: triggerStreakText(trigger),
  };

  // 7) Alerta retenida (quiet/nocturno/anti-spotlight/límite del canal): se
  //    acumula en `pending_digest_events` SIN imagen ni mención suelta; el
  //    digest resumen la publicará cuando haya ≥2 jugadores o salga la noche.
  if (delivery.action === 'queue') {
    await queueDigestEvent(
      context,
      trigger,
      text,
      forumStats.displayName ?? 'Jugador',
      buildForumStatsText(forumStats),
    );
    return;
  }

  // 8) Publicación inmediata: imagen del campeón (el `imagePrompt` de Gemini —
  //    o su respaldo enriquecido — se pasa al generador de Cloudflare Workers
  //    AI) + tarjeta del foro / fallback de canal + registro del cooldown con
  //    `forum_thread_id`.
  await publishRoast(
    context,
    trigger,
    text,
    imagePrompt,
    forumStats,
  );
}
