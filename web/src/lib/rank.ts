/**
 * Comparador Elo real del leaderboard del portal (tier → división → LP).
 *
 * Escala de tiers (mayor = mejor):
 * CHALLENGER > GRANDMASTER > MASTER > DIAMOND > EMERALD > PLATINUM > GOLD >
 * SILVER > BRONZE > IRON > UNRANKED. Las divisiones ordenan I > II > III > IV
 * (los tiers apex MASTER+ no tienen división real). Acepta nombres en inglés
 * y en español (`Maestro`, `Platino`, `Bronce`, `Hierro`…) por si los datos
 * llegan traducidos desde Neon. El desempate final (winrate, partidas jugadas
 * y Riot ID) lo aplica `compareByQueue`.
 *
 * El backend (`GET /api/leaderboard`) ya ordena por Elo real vía
 * `rankSortScore`; este módulo hace que el frontend respete la misma escala
 * —y la cola correcta— en cada pestaña de filtros.
 */

import type { RankInfo } from '../types';

/** Puntaje base por tier; claves normalizadas (mayúsculas, sin tildes/espacios). */
const TIER_SCORES: Record<string, number> = {
  CHALLENGER: 10,
  RETADOR: 10,
  GRANDMASTER: 9,
  GRANMAESTRO: 9,
  MASTER: 8,
  MAESTRO: 8,
  DIAMOND: 7,
  DIAMANTE: 7,
  EMERALD: 6,
  ESMERALDA: 6,
  PLATINUM: 5,
  PLATINO: 5,
  GOLD: 4,
  ORO: 4,
  SILVER: 3,
  PLATA: 3,
  BRONZE: 2,
  BRONCE: 2,
  IRON: 1,
  HIERRO: 1,
};

/** Tiers apex: no tienen división real (la división se ignora al puntuar). */
const APEX_TIERS = new Set([
  'CHALLENGER',
  'RETADOR',
  'GRANDMASTER',
  'GRANMAESTRO',
  'MASTER',
  'MAESTRO',
]);

/** Puntaje de división: I (mejor) > II > III > IV. */
const DIVISION_SCORES: Record<string, number> = { I: 3, II: 2, III: 1, IV: 0 };

/** Normaliza un nombre de tier: sin tildes, mayúsculas y solo letras. */
function normalizeTierName(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
}

/** Winrate (0..1) de una cola; -1 si la cola es null o no hay partidas. */
export function rankWinRate(entry: RankInfo | null | undefined): number {
  if (!entry) return -1;
  const games = entry.wins + entry.losses;
  if (games <= 0) return -1;
  return entry.wins / games;
}

/**
 * `compareRank(queueEntry)`: puntaje Elo de una cola de clasificatorias
 * (mayor = mejor). Tier (×1e12) → división (×1e9) → LP. `null`/`undefined`
 * (unranked) puntúa 0 y queda siempre por debajo de IRON.
 */
export function compareRank(queueEntry: RankInfo | null | undefined): number {
  if (!queueEntry) return 0;

  const normalizedTier = normalizeTierName(queueEntry.tier);
  const tierScore = TIER_SCORES[normalizedTier] ?? 0;
  const divisionScore = APEX_TIERS.has(normalizedTier)
    ? 0
    : (DIVISION_SCORES[(queueEntry.division ?? '').toUpperCase()] ?? 0);
  const leaguePoints = Math.min(Math.max(0, queueEntry.leaguePoints), 999_999_999);

  return tierScore * 1_000_000_000_000 + divisionScore * 1_000_000_000 + leaguePoints;
}

/**
 * Comparador completo para ordenar filas por UNA cola: puntaje Elo
 * (descendente), desempate por winrate (descendente), partidas jugadas
 * (descendente) y, al final, Riot ID (A-Z) para un orden estable.
 */
export function compareByQueue(
  a: { rank: RankInfo | null | undefined; riotId: string },
  b: { rank: RankInfo | null | undefined; riotId: string },
): number {
  const scoreDiff = compareRank(b.rank) - compareRank(a.rank);
  if (scoreDiff !== 0) return scoreDiff;

  const winRateDiff = rankWinRate(b.rank) - rankWinRate(a.rank);
  if (winRateDiff !== 0) return winRateDiff;

  const gamesA = a.rank ? a.rank.wins + a.rank.losses : -1;
  const gamesB = b.rank ? b.rank.wins + b.rank.losses : -1;
  if (gamesA !== gamesB) return gamesB - gamesA;

  return a.riotId.localeCompare(b.riotId, 'es');
}