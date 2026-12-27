import type { IncomingMessage, ServerResponse } from 'node:http';
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { RANKED_QUEUES, REPORTES_LOLSITO_CHANNEL_ID, COLORS } from '../config/constants.js';
import type { LinkedUser, StreakInfo } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import { formatRank, rankSortScore } from '../utils/rank.js';
import { computeStreak } from '../utils/streak.js';
import type { WebContext } from './context.js';
import { requireSession } from './guards.js';
import { HttpError, sendJson } from './http.js';
import { publishCardToForumGallery } from '../services/forumGalleryService.js';
import { roastBannerHash } from '../services/roastImageService.js';

/**
 * Endpoints REST públicos y protegidos del portal web LIGOLEYEN:
 *
 * - `GET /api/leaderboard`: usuarios vinculados con su `discord_id`,
 *   `riot_id`, rangos/LP de SoloQ y Flex, racha actual, campeón principal y
 *   último registro de `ai_roast_logs` (con la `secure_url` cacheada en
 *   `event_banners`/Cloudinary).
 * - `GET /api/posts`: últimos 20 comentarios/alertas generados
 *   (`ai_roast_logs` cruzado con su imagen en Cloudinary) para el muro de
 *   noticias.
 * - `POST /api/posts/publish-ranking`: protegido (sesión de usuario vinculado
 *   o administrador del guild); publica el Top LP y la mayor racha de
 *   derrotas actual en el foro de galería (`FORUM_GALLERY_CHANNEL_ID`,
 *   etiqueta `Ranking`), con #reportes-lolsito (`1557880079407906909`) como
 *   fallback de emergencia.
 */

/** Nº de partidas del historial usadas para campeón principal y racha. */
const HISTORY_LIMIT = 20;

/** Última alerta de un usuario (lo que muestra el leaderboard). */
export interface LastRoastInfo {
  triggerType: string;
  championName: string | null;
  /** `secure_url` cacheada en `event_banners` (Cloudinary); null si no hay. */
  imageUrl: string | null;
  /** Texto del comentario publicado (copy de Gemini; null si es histórico). */
  content: string | null;
  createdAt: string;
}

/** Fila del leaderboard web (una por usuario vinculado). */
export interface LeaderboardRow {
  discordId: string;
  riotId: string;
  solo: RankSnapshot | null;
  flex: RankSnapshot | null;
  streak: StreakInfo | null;
  mainChampion: string | null;
  lastRoast: LastRoastInfo | null;
}

/** Campeón principal: el más frecuente del historial reciente (por championId). */
function campeonMasJugado(history: readonly { championId: number | null }[]): number | null {
  const counts = new Map<number, number>();
  for (const row of history) {
    if (row.championId === null) continue;
    counts.set(row.championId, (counts.get(row.championId) ?? 0) + 1);
  }
  let best: number | null = null;
  let bestCount = 0;
  for (const [championId, count] of counts) {
    if (count > bestCount) {
      best = championId;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Construye las filas del leaderboard: vínculos + rangos SoloQ/Flex guardados
 * por el worker + racha actual + campeón principal + último roast con su
 * imagen cacheada. Nunca lanza por usuario: los fallos parciales quedan null.
 */
export async function buildLeaderboardRows(ctx: WebContext): Promise<LeaderboardRow[]> {
  const { database, ddragon } = ctx.services;

  const [usuarios, soloRanks, flexRanks, latestRoasts] = await Promise.all([
    database.listLinkedUsers(),
    database.listRankStates(RANKED_QUEUES[0].type),
    database.listRankStates(RANKED_QUEUES[1].type),
    database.listLatestRoastsPerUser().catch(() => []),
  ]);

  const soloByPuuid = new Map(soloRanks.map((rank) => [rank.puuid, rank]));
  const flexByPuuid = new Map(flexRanks.map((rank) => [rank.puuid, rank]));
  const roastByUser = new Map(latestRoasts.map((roast) => [roast.discordId, roast]));

  // Imágenes cacheadas en Cloudinary (`event_banners`) de todos los roasts.
  const bannerHashes = latestRoasts
    .filter((roast) => roast.championName)
    .map((roast) => roastBannerHash(roast.championName as string, roast.triggerType));
  const banners = await database.listEventBannersByHashes(bannerHashes).catch(() => new Map());

  // Campeón principal: catálogo Data Dragon resuelto una sola vez.
  const catalog = await ddragon.getChampionCatalog().catch(() => null);

  const rows = await Promise.all(
    usuarios.map(async (usuario): Promise<LeaderboardRow> => {
      const history = await database.listMatchHistory(usuario.puuid, HISTORY_LIMIT).catch(() => []);
      const mainChampionId = campeonMasJugado(history);
      const mainChampion =
        mainChampionId !== null ? catalog?.byKey.get(mainChampionId)?.name ?? null : null;

      const roast = roastByUser.get(usuario.discordId);
      const lastRoast: LastRoastInfo | null = roast
        ? {
            triggerType: roast.triggerType,
            championName: roast.championName,
            content: roast.content,
            imageUrl: roast.championName
              ? banners.get(roastBannerHash(roast.championName, roast.triggerType)) ?? null
              : null,
            createdAt: roast.createdAt,
          }
        : null;

      return {
        discordId: usuario.discordId,
        riotId: `${usuario.gameName}#${usuario.tagLine}`,
        solo: soloByPuuid.get(usuario.puuid) ?? null,
        flex: flexByPuuid.get(usuario.puuid) ?? null,
        streak: computeStreak(history),
        mainChampion,
        lastRoast,
      };
    }),
  );

  return rows.sort((a, b) => {
    const scoreA = a.solo ? rankSortScore(a.solo) : -1;
    const scoreB = b.solo ? rankSortScore(b.solo) : -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return a.riotId.localeCompare(b.riotId, 'es');
  });
}

/** Serializa una fila del leaderboard para la respuesta JSON. */
function serializarFilaLeaderboard(row: LeaderboardRow) {
  const serializeRank = (rank: RankSnapshot | null) =>
    rank
      ? {
          tier: rank.tier,
          division: rank.division,
          leaguePoints: rank.leaguePoints,
          wins: rank.wins,
          losses: rank.losses,
          rank: formatRank(rank),
        }
      : null;
  return {
    discordId: row.discordId,
    riotId: row.riotId,
    solo: serializeRank(row.solo),
    flex: serializeRank(row.flex),
    streak: row.streak,
    mainChampion: row.mainChampion,
    lastRoast: row.lastRoast,
  };
}

/** `GET /api/leaderboard`: ranking completo para la web (público). */
export async function handleLeaderboard(
  ctx: WebContext,
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const rows = await buildLeaderboardRows(ctx);
  sendJson(res, 200, {
    updatedAt: new Date().toISOString(),
    entries: rows.map(serializarFilaLeaderboard),
  });
}

/**
 * `GET /api/posts`: muro de noticias con los últimos 20 comentarios/alertas
 * generados (`ai_roast_logs` + imagen Cloudinary + Riot ID del autor).
 */
export async function handlePosts(
  ctx: WebContext,
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { database } = ctx.services;
  const [logs, usuarios] = await Promise.all([
    database.listRecentRoasts(20),
    database.listLinkedUsers().catch(() => [] as LinkedUser[]),
  ]);

  const userByDiscordId = new Map(usuarios.map((usuario) => [usuario.discordId, usuario]));
  const bannerHashes = logs
    .filter((log) => log.championName)
    .map((log) => roastBannerHash(log.championName as string, log.triggerType));
  const banners = await database.listEventBannersByHashes(bannerHashes).catch(() => new Map());

  sendJson(res, 200, {
    updatedAt: new Date().toISOString(),
    posts: logs.map((log) => {
      const author = userByDiscordId.get(log.discordId);
      return {
        id: log.id,
        discordId: log.discordId,
        riotId: author ? `${author.gameName}#${author.tagLine}` : null,
        triggerType: log.triggerType,
        championName: log.championName,
        matchId: log.matchId,
        imageUrl: log.championName
          ? banners.get(roastBannerHash(log.championName, log.triggerType)) ?? null
          : null,
        content: log.content,
        createdAt: log.createdAt,
      };
    }),
  });
}

/**
 * ¿El usuario de la sesión puede publicar? Cuenta Riot vinculada O permiso de
 * administrador en el guild del bot.
 */
async function puedePublicarRanking(ctx: WebContext, discordId: string): Promise<boolean> {
  const linked = await ctx.services.database
    .getLinkedUserByDiscordId(discordId)
    .catch(() => null);
  if (linked) return true;

  const client = ctx.client;
  if (!client) return false;
  try {
    const guild = await client.guilds.fetch(ctx.config.discordGuildId);
    const member = await guild.members.fetch(discordId);
    return member.permissions.has(PermissionFlagsBits.Administrator);
  } catch (error) {
    logger.debug('No se pudo comprobar el rol admin del publicador', { error });
    return false;
  }
}

/**
 * `POST /api/posts/publish-ranking`: protegido. Genera el ranking (Top LP
 * SoloQ + mayor racha de derrotas actual) y lo publica en el Canal de Foro en
 * modo galería (`FORUM_GALLERY_CHANNEL_ID`, destino principal, etiqueta
 * `Ranking` auto-asignada). `#reportes-lolsito` (`1557880079407906909`) queda
 * como fallback de emergencia (foro no configurado/inexistente/con fallo).
 */
export async function handlePublishRanking(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const session = requireSession(ctx, req);

  const authorized = await puedePublicarRanking(ctx, session.sub);
  if (!authorized) {
    throw new HttpError(
      403,
      'forbidden',
      'Se requiere una cuenta Riot vinculada o rol de administrador.',
    );
  }

  const client = ctx.client;
  if (!client) {
    throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
  }

  const rows = await buildLeaderboardRows(ctx);
  const ranked = rows.filter((row) => row.solo !== null);
  const topLp = ranked[0] ?? null;
  const worstLossStreak = rows
    .filter((row) => row.streak?.kind === 'loss')
    .sort((a, b) => (b.streak?.count ?? 0) - (a.streak?.count ?? 0))[0] ?? null;

  const topLpValue = topLp?.solo
    ? `**${topLp.riotId}** — ${formatRank(topLp.solo)}`
    : 'Sin clasificatorias registradas todavía.';
  const streakValue =
    worstLossStreak?.streak && worstLossStreak.streak.kind === 'loss'
      ? `**${worstLossStreak.riotId}** — ${worstLossStreak.streak.count} derrota${
          worstLossStreak.streak.count === 1 ? '' : 's'
        } seguidas. ¡A respirar Grieta!`
      : 'Nadie está en racha de derrotas ahora mismo. 💪';

  // 1) Destino PRINCIPAL: tarjeta del ranking en el foro de galería
  //    (`forum.threads.create` con la etiqueta `Ranking` auto-asignada).
  const forumResult = await publishCardToForumGallery(
    client,
    ctx.config.forumGalleryChannelId,
    {
      name: '📊 Ranking LOLSITO',
      text: 'Top LP (SoloQ) y mayor racha de derrotas actual, publicados desde el portal web de LIGOLEYEN.',
      imageUrl: null,
      color: COLORS.brand,
      tag: 'Ranking',
      fields: [
        { name: '🏆 Top LP (SoloQ)', value: topLpValue },
        { name: '📉 Mayor racha de derrotas actual', value: streakValue },
      ],
      footer: `Publicado por ${session.username} vía portal LIGOLEYEN`,
    },
  );
  if (forumResult.published && forumResult.threadId) {
    logger.info('Ranking publicado en la galería del foro desde el portal web', {
      publishedBy: session.sub,
      threadId: forumResult.threadId,
    });
    sendJson(res, 200, {
      ok: true,
      destination: 'forum',
      threadId: forumResult.threadId,
      threadUrl: forumResult.threadUrl,
      channelId: ctx.config.forumGalleryChannelId,
    });
    return;
  }
  if (ctx.config.forumGalleryChannelId !== null) {
    logger.warn(
      'El foro de galería no está disponible; fallback del ranking a #reportes-lolsito',
      { skippedReason: forumResult.skippedReason },
    );
  }

  // 2) Fallback de emergencia (o destino único sin foro): embed en
  //    #reportes-lolsito, comportamiento histórico intacto.
  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('📊 Ranking LOLSITO — publicación desde el portal web')
    .addFields(
      { name: '🏆 Top LP (SoloQ)', value: topLpValue, inline: false },
      { name: '📉 Mayor racha de derrotas actual', value: streakValue, inline: false },
    )
    .setFooter({ text: `Publicado por ${session.username} vía portal LIGOLEYEN` })
    .setTimestamp();

  let channel;
  try {
    channel = await client.channels.fetch(REPORTES_LOLSITO_CHANNEL_ID);
  } catch (error) {
    logger.error('No se pudo acceder a #reportes-lolsito desde la API web', { error });
    throw new HttpError(502, 'channel_unavailable', 'No pude acceder al canal de reportes.');
  }
  if (!channel || !channel.isSendable()) {
    throw new HttpError(502, 'channel_unavailable', 'El canal de reportes no admite mensajes.');
  }

  const mensaje = await channel.send({ embeds: [embed] });
  logger.info('Ranking publicado en #reportes-lolsito desde el portal web', {
    publishedBy: session.sub,
    messageId: mensaje.id,
  });
  sendJson(res, 200, {
    ok: true,
    destination: 'channel',
    messageId: mensaje.id,
    channelId: REPORTES_LOLSITO_CHANNEL_ID,
  });
}
