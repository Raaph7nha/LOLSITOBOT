import { describe, expect, it } from 'vitest';
import type { MatchReportRow } from '../src/types/app.js';
import { computeStreak } from '../src/utils/streak.js';

function row(win: boolean | null): MatchReportRow {
  return {
    matchId: 'M',
    puuid: 'P',
    discordId: 'D',
    queueId: 420,
    championId: 1,
    win,
    playedAt: 1,
    status: 'sent',
    payloadJson: null,
    createdAt: '',
    sentAt: null,
    attempts: 0,
    lastError: null,
  };
}

describe('computeStreak', () => {
  it('devuelve null con historial vacío', () => {
    expect(computeStreak([])).toBeNull();
  });

  it('cuenta victorias consecutivas', () => {
    expect(computeStreak([row(true), row(true), row(true), row(false)])).toEqual({
      kind: 'win',
      count: 3,
    });
  });

  it('cuenta derrotas consecutivas', () => {
    expect(computeStreak([row(false), row(false), row(false), row(true)])).toEqual({
      kind: 'loss',
      count: 3,
    });
  });

  it('ignora resultados desconocidos al inicio', () => {
    expect(computeStreak([row(null), row(true)])).toBeNull();
  });

  it('detiene la racha al primer resultado distinto', () => {
    expect(computeStreak([row(true), row(true), row(false), row(true)])).toEqual({
      kind: 'win',
      count: 2,
    });
  });
});
