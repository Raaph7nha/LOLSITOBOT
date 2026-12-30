import type { IncomingMessage, ServerResponse } from 'node:http';
import { EmbedBuilder, PermissionFlagsBits, type GuildBasedChannel } from 'discord.js';
import { CHAT_LIGOLEYEN_CHANNEL_ID, RANKED_QUEUES, COLORS } from '../config/constants.js';
import type { LinkedUser, StreakInfo } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import { formatRank, rankSortScore } from '../utils/rank.js';
import { computeStreak } from '../utils/streak.js';
import type { WebContext } from './context.js';
import { requireSession } from './guards.js';
import { HttpError, optionalString, readJsonBody, sendJson } from './http.js';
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
 *   derrotas actual COMO MENSAJE DIRECTO en el chat general
 *   `#chat-ligoleyen` (`CHAT_LIGOLEYEN_CHANNEL_ID` = `1557880018032402503`).
 *   DECISIÓN EXPLÍCITA: el botón "PUBLICAR RANKING EN DISCORD" MANTIENE el
 *   chat general `1557880018032402503` — NO se mueve al canal de
 *   alertas/reportes `1583450880940965999` (`CANAL_ALERTAS_REPORTES_ID`),
 *   que es exclusivo de reportes de partidas, alertas de rango, reportes
 *   semanales y comentarios automáticos. El body admite un `channelId`
 *   explícito (snowflake del guild) para elegir otro canal de texto. Este
 *   flujo YA NO usa el foro de galería (`FORUM_GALLERY_CHANNEL_ID`): no crea
 *   hilos ni tiene fallback al foro, y el canal obsoleto
 *   `1557880079407906909` tampoco se usa.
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
  /**
   * Slot del vínculo LoL de la fila: `principal` o `secundaria`. Un mismo
   * miembro puede ocupar DOS filas (una por cuenta) con su propio Riot ID y
   * rango; la web etiqueta las secundarias para no confundirlas.
   */
  cuenta: 'principal' | 'secundaria';
  /**
   * Puesto OFICIAL 1-based del ranking, calculado de forma determinista tras
   * ordenar (score de SoloQ descendente, luego Riot ID). La web lo muestra
   * como columna `#` SIN importar el filtro de visualización activo.
   */
  posicion: number;
}

/**
 * Normaliza un Riot ID para DEDUPLICAR: NFC, minúsculas y espacios únicos.
 * `KtadorDKalista#x ZOE` y `ktadordkalista#x  zoe` son la MISMA cuenta
 * (espacios/newlines accidentales al vincular o cambiar de nick).
 */
export function normalizarRiotIdParaDedup(riotId: string): string {
  return riotId.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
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

  // Cuentas LoL secundarias (`lol_secondary_*`): también participan del
  // ranking con su propio rango de `rank_state` (el worker las refresca en
  // cada ciclo). Antes se descartaban por completo y cuentas como
  // `ULG TuSalvador#ULG` (Maestro 223 LP) no aparecían en la web.
  const secundarias = await database
    .listLolSecondaryAccounts()
    .catch(
      () =>
        [] as Array<{
          discordId: string;
          puuid: string;
          gameName: string;
          tagLine: string;
        }>,
    );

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
        cuenta: 'principal' as const,
        // Provisional: la posición oficial se asigna tras ordenar.
        posicion: 0,
      };
    }),
  );

  // ── Candidatas: principales + secundarias (con su PUID para deduplicar) ──
  const candidatas: Array<{ fila: LeaderboardRow; puuid: string }> = usuarios.map(
    (usuario, indice) => ({ fila: rows[indice]!, puuid: usuario.puuid }),
  );
  for (const secundaria of secundarias) {
    candidatas.push({
      fila: {
        discordId: secundaria.discordId,
        riotId: `${secundaria.gameName}#${secundaria.tagLine}`,
        solo: soloByPuuid.get(secundaria.puuid) ?? null,
        flex: flexByPuuid.get(secundaria.puuid) ?? null,
        streak: null,
        mainChampion: null,
        lastRoast: null,
        cuenta: 'secundaria',
        posicion: 0,
      },
      puuid: secundaria.puuid,
    });
  }

  // ── Deduplicación por PUID y por Riot ID normalizado ─────────────────────
  // La MISMA cuenta nunca puede aparecer dos veces (p. ej. `KtadorDKalista#x
  // ZOE` como principal de un miembro y secundaria de otro, o vinculada a dos
  // Discord con espacios/newlines distintos en el Riot ID). Prioridad
  // determinista: principal > secundaria y, entre iguales, con rango
  // (`rank_state` SoloQ/Flex) > sin clasificar. `Array.sort` es estable: el
  // orden interno (vinculación/consulta) se preserva dentro de cada prioridad.
  const prioridadCandidata = (candidata: { fila: LeaderboardRow }): number =>
    (candidata.fila.cuenta === 'principal' ? 0 : 10) +
    (candidata.fila.solo !== null || candidata.fila.flex !== null ? 0 : 1);

  const puidsVistos = new Set<string>();
  const riotIdsVistos = new Set<string>();
  const unicas: LeaderboardRow[] = [];
  for (const candidata of [...candidatas].sort(
    (a, b) => prioridadCandidata(a) - prioridadCandidata(b),
  )) {
    if (puidsVistos.has(candidata.puuid)) continue;
    const claveRiotId = normalizarRiotIdParaDedup(candidata.fila.riotId);
    if (riotIdsVistos.has(claveRiotId)) continue;
    puidsVistos.add(candidata.puuid);
    riotIdsVistos.add(claveRiotId);
    unicas.push(candidata.fila);
  }

  // ── Orden determinista + posición oficial 1-based ────────────────────────
  // Score de SoloQ descendente (sin rango al final) y desempate por Riot ID.
  // La posición se asigna DESPUÉS de ordenar: la web la muestra como `#`
  // aunque el usuario cambie el filtro de visualización.
  unicas.sort((a, b) => {
    const scoreA = a.solo ? rankSortScore(a.solo) : -1;
    const scoreB = b.solo ? rankSortScore(b.solo) : -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return a.riotId.localeCompare(b.riotId, 'es');
  });
  return unicas.map((fila, indice) => ({ ...fila, posicion: indice + 1 }));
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
    cuenta: row.cuenta,
    posicion: row.posicion,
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
 * SoloQ + mayor racha de derrotas actual) y lo publica como mensaje directo
 * (embed/resumen) en el chat general `#chat-ligoleyen`
 * (`1557880018032402503`), o en el `channelId` explícito del body si se
 * envía. SIN foro: este flujo no crea hilos en la galería de crónicas ni
 * tiene fallback a `FORUM_GALLERY_CHANNEL_ID` (`1585083107730661486`).
 */
export async function handlePublishRanking(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const session = requireSession(ctx, req);

  // Body opcional: `{ channelId }` explícito enviado desde la web (si falta o
  // el body viene vacío, se usa el destino por defecto: #chat-ligoleyen).
  let body: Record<string, unknown> = {};
  try {
    body = await readJsonBody(req);
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== 'empty_body') throw error;
  }
  const canalExplicito = optionalString(body, 'channelId');
  if (canalExplicito !== null && !/^\d{17,20}$/.test(canalExplicito)) {
    throw new HttpError(400, 'canal_invalido', 'El "channelId" debe ser un snowflake válido del servidor.');
  }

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

  // Embed/resumen del ranking publicado COMO MENSAJE DIRECTO en el canal de
  // texto destino (chat general #chat-ligoleyen por defecto, o el
  // `channelId` explícito del body). SIN foro: no se crea ningún hilo en la
  // galería de crónicas ni existe fallback a `FORUM_GALLERY_CHANNEL_ID`.
  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('📊 Ranking LOLSITO — publicación desde el portal web')
    .addFields(
      { name: '🏆 Top LP (SoloQ)', value: topLpValue, inline: false },
      { name: '📉 Mayor racha de derrotas actual', value: streakValue, inline: false },
    )
    .setFooter({ text: `Publicado por ${session.username} vía portal LIGOLEYEN` })
    .setTimestamp();

  // Resolución del canal destino: explícito del body (validado contra el
  // guild) o #chat-ligoleyen por defecto.
  let channel: GuildBasedChannel | null = null;
  let destinoChannelId = CHAT_LIGOLEYEN_CHANNEL_ID;
  if (canalExplicito !== null) {
    const guild = await client.guilds.fetch(ctx.config.discordGuildId);
    const canal = await guild.channels.fetch(canalExplicito).catch(() => null);
    if (!canal || !canal.isSendable()) {
      throw new HttpError(
        400,
        'canal_invalido',
        'El canal indicado no existe en el servidor o no admite mensajes.',
      );
    }
    channel = canal;
    destinoChannelId = canalExplicito;
  } else {
    try {
      // El id es un canal del guild; el narrowing a GuildBasedChannel es
      // seguro (los DM no son destinos posibles de esta configuración).
      channel = (await client.channels.fetch(CHAT_LIGOLEYEN_CHANNEL_ID)) as GuildBasedChannel | null;
    } catch (error) {
      logger.error('No se pudo acceder a #chat-ligoleyen desde la API web', { error });
      throw new HttpError(502, 'channel_unavailable', 'No pude acceder al canal de destino.');
    }
  }
  if (!channel || !channel.isSendable()) {
    throw new HttpError(502, 'channel_unavailable', 'El canal de destino no admite mensajes.');
  }

  // Sin menciones: ni @everyone/@here ni pings accidentales.
  const mensaje = await channel.send({
    embeds: [embed],
    allowedMentions: { parse: [] },
  });
  logger.info('Ranking publicado desde el portal web', {
    publishedBy: session.sub,
    messageId: mensaje.id,
    channelId: destinoChannelId,
  });
  sendJson(res, 200, {
    ok: true,
    destination: 'channel',
    messageId: mensaje.id,
    channelId: destinoChannelId,
  });
}
