import { EmbedBuilder } from 'discord.js';
import { RANKED_QUEUES } from '../config/constants.js';
import type { BotDatabase, WeeklyMatchRow } from '../db/database.js';
import type { MatchReportPayload } from '../types/app.js';
import type { LinkedUser } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import type { RankSnapshot } from '../types/riot.js';
import { calculateKda, formatDecimal } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { formatRank, rankSortScore } from '../utils/rank.js';

/** Ventana del reporte semanal (7 días hacia atrás). */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

interface AgregadoSemanal {
  discordId: string;
  games: number;
  wins: number;
  losses: number;
  kills: number;
  deaths: number;
  assists: number;
  bestWinStreak: number;
  worstLossStreak: number;
}

export interface WeeklyReport {
  content: string;
  embed: EmbedBuilder;
}

function parsePayload(json: string | null): Partial<MatchReportPayload> | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Partial<MatchReportPayload>;
  } catch {
    return null;
  }
}

function kdaOf(agg: AgregadoSemanal): number {
  return calculateKda(agg.kills, agg.assists, agg.deaths);
}

/** Agrupa las partidas de la semana por jugador y calcula KDA y rachas. */
export function aggregateWeekly(rows: readonly WeeklyMatchRow[]): Map<string, AgregadoSemanal> {
  const byUser = new Map<string, WeeklyMatchRow[]>();
  for (const row of rows) {
    const list = byUser.get(row.discordId);
    if (list) list.push(row);
    else byUser.set(row.discordId, [row]);
  }

  const resultado = new Map<string, AgregadoSemanal>();
  for (const [discordId, userRows] of byUser) {
    const agg: AgregadoSemanal = {
      discordId,
      games: 0,
      wins: 0,
      losses: 0,
      kills: 0,
      deaths: 0,
      assists: 0,
      bestWinStreak: 0,
      worstLossStreak: 0,
    };

    // Más antiguas primero para calcular rachas correctas.
    const sorted = [...userRows].sort(
      (a, b) => (a.playedAt ?? 0) - (b.playedAt ?? 0),
    );
    let currentWinStreak = 0;
    let currentLossStreak = 0;

    for (const row of sorted) {
      if (row.win === true) {
        agg.wins += 1;
        currentWinStreak += 1;
        currentLossStreak = 0;
      } else if (row.win === false) {
        agg.losses += 1;
        currentLossStreak += 1;
        currentWinStreak = 0;
      } else {
        continue; // sin resultado todavía: no cuenta como victoria ni derrota
      }
      agg.games += 1;
      agg.bestWinStreak = Math.max(agg.bestWinStreak, currentWinStreak);
      agg.worstLossStreak = Math.max(agg.worstLossStreak, currentLossStreak);

      const payload = parsePayload(row.payloadJson);
      if (payload) {
        agg.kills += payload.kills ?? 0;
        agg.deaths += payload.deaths ?? 0;
        agg.assists += payload.assists ?? 0;
      }
    }

    resultado.set(discordId, agg);
  }
  return resultado;
}

function mention(discordId: string): string {
  return `<@${discordId}>`;
}

function aggLine(agg: AgregadoSemanal): string {
  return `${mention(agg.discordId)} · ${agg.games} ${agg.games === 1 ? 'partida' : 'partidas'} (${agg.wins}V-${agg.losses}D) · KDA ${formatDecimal(kdaOf(agg))}`;
}

/**
 * Construye el reporte semanal de los últimos 7 días: top LP (Solo/Dúo), mejor
 * KDA, más partidas, racha/tilt y Muro de la Vergüenza. Todos los involucrados
 * aparecen mencionados tanto en el `content` como dentro del embed.
 */
export async function buildWeeklyReport(context: BotContext): Promise<WeeklyReport> {
  const db: BotDatabase = context.database;
  const sinceMs = Date.now() - WEEK_MS;

  const [rows, rankStates, linkedUsers] = await Promise.all([
    db.listWeeklyMatchRows(sinceMs),
    db.listRankStates(RANKED_QUEUES[0].type),
    db.listLinkedUsers(),
  ]);

  const aggs = [...aggregateWeekly(rows).values()];
  const active = aggs.filter((agg) => agg.games > 0);

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('📊 Reporte semanal (últimos 7 días)')
    .setTimestamp(new Date());

  const involved = new Set<string>();
  const sections: string[] = [];

  // ── Top LP (Solo/Dúo) ──
  const nameByPuuid = new Map(linkedUsers.map((user) => [user.puuid, user]));
  const ranked: { rank: RankSnapshot; user: LinkedUser }[] = [];
  for (const rank of rankStates) {
    const user = nameByPuuid.get(rank.puuid);
    if (user) ranked.push({ rank, user });
  }
  ranked.sort((a, b) => rankSortScore(b.rank) - rankSortScore(a.rank));
  const top = ranked[0];
  if (top?.user) {
    involved.add(top.user.discordId);
    sections.push(
      `🏆 **Top LP (Solo/Dúo)**\n${mention(top.user.discordId)} · ${formatRank(top.rank)} · ${top.user.gameName}#${top.user.tagLine}`,
    );
  }

  if (active.length === 0) {
    embed.setDescription(
      [
        'Sin partidas registradas esta semana. 😴',
        sections.join('\n\n') || '_Nadie jugó: el Muro de la Vergüenza está vacío por ahora._',
      ].join('\n\n'),
    );
    return { content: '📊 **Reporte semanal**: sin partidas registradas esta semana.', embed };
  }

  // ── Más partidas ──
  const mostGames = [...active].sort((a, b) => b.games - a.games || b.wins - a.wins)[0];
  if (mostGames) {
    involved.add(mostGames.discordId);
    sections.push(`🎮 **Más partidas**\n${aggLine(mostGames)}`);
  }

  // ── Mejor KDA / Muro de la Vergüenza ──
  const byKda = [...active].sort((a, b) => kdaOf(b) - kdaOf(a));
  const bestKda = byKda[0];
  if (bestKda) {
    involved.add(bestKda.discordId);
    sections.push(`💥 **Mejor KDA**\n${aggLine(bestKda)}`);
  }
  if (active.length >= 2) {
    const shame = byKda[byKda.length - 1];
    if (shame && shame.discordId !== bestKda?.discordId) {
      involved.add(shame.discordId);
      sections.push(`🧱 **Muro de la Vergüenza**\n${aggLine(shame)}`);
    }
  }

  // ── Racha / tilt ──
  const hottestStreak = [...active].sort((a, b) => b.bestWinStreak - a.bestWinStreak)[0];
  if (hottestStreak && hottestStreak.bestWinStreak >= 2) {
    involved.add(hottestStreak.discordId);
    sections.push(
      `🔥 **Racha**\n${mention(hottestStreak.discordId)} · ${hottestStreak.bestWinStreak} victorias seguidas`,
    );
  }
  const mostTilted = [...active].sort((a, b) => b.worstLossStreak - a.worstLossStreak)[0];
  if (mostTilted && mostTilted.worstLossStreak >= 2) {
    involved.add(mostTilted.discordId);
    sections.push(
      `🌀 **Tilt del semana**\n${mention(mostTilted.discordId)} · ${mostTilted.worstLossStreak} derrotas seguidas (quítele el teclado)`,
    );
  }

  const totalGames = active.reduce((sum, agg) => sum + agg.games, 0);
  embed.setDescription(sections.join('\n\n'));
  embed.setFooter({ text: `${totalGames} ${totalGames === 1 ? 'partida' : 'partidas'} registradas esta semana · PostgreSQL` });

  const mentions = [...involved].map(mention).join(' ');
  return {
    content: `📊 **Reporte semanal** (últimos 7 días)\n${mentions}`,
    embed,
  };
}

/** Envía el reporte semanal al canal configurado (job automático o /reporte-semanal). */
export async function sendWeeklyReport(
  context: BotContext,
  channelId: string,
): Promise<void> {
  const { content, embed } = await buildWeeklyReport(context);
  const channel = await context.client.channels.fetch(channelId);
  if (!channel || !channel.isSendable()) {
    logger.warn('Canal de reporte semanal inválido; reporte no enviado', { channelId });
    return;
  }
  await channel.send({ content, embeds: [embed] });
}
