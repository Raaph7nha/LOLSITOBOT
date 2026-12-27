import { COLORS } from '../config/constants.js';
import type { MatchDetails } from '../types/riot.js';
import { formatPercent } from './format.js';

export interface DuoStats {
  games: number;
  wins: number;
  losses: number;
  winRate: number | null;
  /** Promedio por partida de (K1 + A1 + K2 + A2) / max(1, D1 + D2). */
  combinedKda: number | null;
}

export interface DuoVerdict {
  title: string;
  text: string;
  color: number;
}

export function computeDuoStats(
  matches: MatchDetails[],
  puuidA: string,
  puuidB: string,
): DuoStats {
  let games = 0;
  let wins = 0;
  let kdaSum = 0;

  for (const match of matches) {
    const a = match.info.participants.find((participante) => participante.puuid === puuidA);
    const b = match.info.participants.find((participante) => participante.puuid === puuidB);
    if (!a || !b || a.teamId !== b.teamId) continue;

    games += 1;
    if (a.win === true) wins += 1;
    const killsAndAssists = a.kills + a.assists + b.kills + b.assists;
    const deaths = Math.max(1, a.deaths + b.deaths);
    kdaSum += killsAndAssists / deaths;
  }

  const losses = games - wins;
  return {
    games,
    wins,
    losses,
    winRate: games > 0 ? wins / games : null,
    combinedKda: games > 0 ? kdaSum / games : null,
  };
}

export function getDuoVerdict(stats: DuoStats): DuoVerdict {
  if (stats.games === 0) {
    return {
      title: 'Química por estrenar',
      text: 'No coincidieron en sus últimas 20 partidas. ¿Seguro que son amigos o solo compañeros de servidor?',
      color: COLORS.neutral,
    };
  }

  if (stats.games < 3) {
    return {
      title: 'Muestra insuficiente',
      text: `Solo ${stats.games} ${stats.games === 1 ? 'partida juntos' : 'partidas juntos'}: demasiado poco para juzgar (o para echarles la culpa).`,
      color: COLORS.info,
    };
  }

  const rate = stats.winRate ?? 0;
  const rateText = formatPercent(rate);
  if (rate >= 0.65) {
    return {
      title: 'Dúo de oro',
      text: `${rateText} de winrate en ${stats.games} partidas. Hay química de verdad: no lo arruinen jugando cansados.`,
      color: COLORS.gold,
    };
  }
  if (rate >= 0.5) {
    return {
      title: 'Sinergia cuestionable',
      text: `${rateText} de winrate. Ni para presumir ni para separarse: la definición misma de "depende del día".`,
      color: COLORS.brand,
    };
  }
  return {
    title: 'Dúos malditos',
    text: `${rateText} de winrate. Mejor jueguen separados, por el bien de su ELO y de su amistad.`,
    color: COLORS.loss,
  };
}
