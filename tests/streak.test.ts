import { describe, expect, it } from 'vitest';
import type { MatchReportRow } from '../src/types/app.js';
import { computeStreak } from '../src/utils/streak.js';

function fila(win: boolean | null): MatchReportRow {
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
    expect(computeStreak([fila(true), fila(true), fila(true), fila(false)])).toEqual({
      kind: 'win',
      count: 3,
    });
  });

  it('cuenta derrotas consecutivas', () => {
    expect(computeStreak([fila(false), fila(false), fila(false), fila(true)])).toEqual({
      kind: 'loss',
      count: 3,
    });
  });

  it('ignora resultados desconocidos al inicio', () => {
    expect(computeStreak([fila(null), fila(true)])).toBeNull();
  });

  it('detiene la racha al primer resultado distinto', () => {
    expect(computeStreak([fila(true), fila(true), fila(false), fila(true)])).toEqual({
      kind: 'win',
      count: 2,
    });
  });
});
