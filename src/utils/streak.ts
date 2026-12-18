import type { MatchReportRow, StreakInfo } from '../types/app.js';

/**
 * Calcula la racha actual a partir del historial ordenado del más reciente al más
 * antiguo. Se ignoran las partidas cuyo resultado todavía no se conoce.
 */
export function computeStreak(history: readonly MatchReportRow[]): StreakInfo | null {
  const first = history[0];
  if (!first || first.win === null) return null;

  const kind: StreakInfo['kind'] = first.win ? 'win' : 'loss';
  let count = 0;

  for (const row of history) {
    if (row.win === null) break;
    const rowKind: StreakInfo['kind'] = row.win ? 'win' : 'loss';
    if (rowKind !== kind) break;
    count += 1;
  }

  return { kind, count };
}
