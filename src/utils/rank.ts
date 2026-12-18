import { APEX_TIERS, COLORS, DIVISIONS, TIER_LABELS_ES, TIER_ORDER } from '../config/constants.js';
import type { RankChange } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { formatWinRate } from './format.js';

/** Posición absoluta de una división: a mayor valor, mejor rango. */
export function rankOrdinal(rank: Pick<RankSnapshot, 'tier' | 'division'>): number | null {
  if (!rank.tier) return null;
  const tier = rank.tier.toUpperCase();
  const tierIndex = TIER_ORDER.indexOf(tier);
  if (tierIndex < 0) return null;

  // Los tiers apex no tienen divisiones reales; se usa el mismo desplazamiento
  // que la división I para que Maestro quede por encima de Diamante I.
  if (APEX_TIERS.includes(tier)) return tierIndex * 4 + 3;

  const divisionIndex = rank.division ? DIVISIONS.indexOf(rank.division.toUpperCase()) : -1;
  return tierIndex * 4 + (divisionIndex >= 0 ? 3 - divisionIndex : 0);
}

export function detectRankChange(before: RankSnapshot, after: RankSnapshot): RankChange | null {
  const previousOrdinal = rankOrdinal(before);
  const currentOrdinal = rankOrdinal(after);

  if (previousOrdinal === null && currentOrdinal === null) return null;
  if (previousOrdinal === null) return { kind: 'placed', queueType: after.queueType };
  if (currentOrdinal === null) return { kind: 'unranked', queueType: after.queueType };
  if (currentOrdinal > previousOrdinal) return { kind: 'promoted', queueType: after.queueType };
  if (currentOrdinal < previousOrdinal) return { kind: 'demoted', queueType: after.queueType };
  return null;
}

/**
 * Clasifica un cambio de rango con más matices que `detectRankChange`: distingue
 * descenso de división, caída de liga completa y pérdida fuerte de LP (≥ 25) sin
 * cambio de división. Devuelve null si no hay cambio relevante.
 */
export function classifyRankChange(
  before: RankSnapshot,
  after: RankSnapshot,
): RankChange | null {
  const previousOrdinal = rankOrdinal(before);
  const currentOrdinal = rankOrdinal(after);
  const lpDelta = after.leaguePoints - before.leaguePoints;

  if (previousOrdinal === null && currentOrdinal === null) return null;
  if (previousOrdinal === null) return { kind: 'placed', queueType: after.queueType };
  if (currentOrdinal === null) return { kind: 'unranked', queueType: after.queueType };
  if (currentOrdinal > previousOrdinal) return { kind: 'promoted', queueType: after.queueType };
  if (currentOrdinal < previousOrdinal) {
    const beforeTier = (before.tier ?? '').toUpperCase();
    const afterTier = (after.tier ?? '').toUpperCase();
    return {
      kind: beforeTier !== afterTier ? 'demoted_tier' : 'demoted_division',
      queueType: after.queueType,
    };
  }
  // Mismo tier y división: pérdida acumulada de LP significativa.
  if (lpDelta <= -25) return { kind: 'lp_loss', queueType: after.queueType };
  return null;
}

export function tierLabel(tier: string): string {
  const upper = tier.toUpperCase();
  return TIER_LABELS_ES[upper] ?? upper.charAt(0) + upper.slice(1).toLowerCase();
}

export function formatRankLabel(rank: Pick<RankSnapshot, 'tier' | 'division'>): string {
  if (!rank.tier) return 'Sin clasificar';
  const tier = tierLabel(rank.tier);
  if (APEX_TIERS.includes(rank.tier.toUpperCase()) || !rank.division) return tier;
  return `${tier} ${rank.division}`;
}

export function formatRank(rank: Pick<RankSnapshot, 'tier' | 'division' | 'leaguePoints'>): string {
  if (!rank.tier) return 'Sin clasificar';
  return `${formatRankLabel(rank)} · ${rank.leaguePoints} LP`;
}

export function formatSeasonRecord(rank: Pick<RankSnapshot, 'wins' | 'losses' | 'tier'>): string {
  if (rank.wins + rank.losses === 0) return 'Sin partidas clasificatorias esta temporada.';
  return `${formatWinRate(rank.wins, rank.losses)} WR · ${rank.wins}V / ${rank.losses}D`;
}

export function rankSortScore(rank: Pick<RankSnapshot, 'tier' | 'division' | 'leaguePoints'>): number {
  const ordinal = rankOrdinal(rank);
  if (ordinal === null) return -1;
  return ordinal * 100_000 + Math.max(0, rank.leaguePoints);
}

export function tierColor(tier: string | null | undefined): number {
  switch ((tier ?? '').toUpperCase()) {
    case 'IRON':
      return 0x6e7b8b;
    case 'BRONZE':
      return 0xa97142;
    case 'SILVER':
      return 0x95a5a6;
    case 'GOLD':
      return COLORS.gold;
    case 'PLATINUM':
      return 0x1fbfa6;
    case 'EMERALD':
      return COLORS.win;
    case 'DIAMOND':
      return 0x5dade2;
    case 'MASTER':
      return COLORS.purple;
    case 'GRANDMASTER':
      return COLORS.loss;
    case 'CHALLENGER':
      return COLORS.info;
    default:
      return COLORS.neutral;
  }
}
