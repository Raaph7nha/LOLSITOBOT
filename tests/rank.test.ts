import { describe, expect, it } from 'vitest';
import type { RankSnapshot } from '../src/types/riot.js';
import { detectRankChange, rankOrdinal, rankSortScore } from '../src/utils/rank.js';

function rank(
  tier: string | null,
  division: string | null,
  leaguePoints = 0,
): RankSnapshot {
  return {
    puuid: 'P',
    queueType: 'RANKED_SOLO_5x5',
    tier,
    division,
    leaguePoints,
    wins: 0,
    losses: 0,
  };
}

describe('rankOrdinal', () => {
  it('ordena divisiones dentro de la misma liga', () => {
    expect(rankOrdinal(rank('GOLD', 'IV'))).toBeLessThan(rankOrdinal(rank('GOLD', 'I')));
  });

  it('ordena ligas distintas', () => {
    expect(rankOrdinal(rank('SILVER', 'I'))).toBeLessThan(rankOrdinal(rank('GOLD', 'IV')));
  });

  it('coloca los tiers apex por encima de Diamante', () => {
    expect(rankOrdinal(rank('DIAMOND', 'I'))).toBeLessThan(rankOrdinal(rank('MASTER', null)));
  });

  it('devuelve null sin tier', () => {
    expect(rankOrdinal(rank(null, null))).toBeNull();
  });
});

describe('rankSortScore', () => {
  it('ordena por LP dentro del mismo rango', () => {
    expect(rankSortScore(rank('GOLD', 'I', 10))).toBeLessThan(
      rankSortScore(rank('GOLD', 'I', 50)),
    );
  });

  it('los sin rango quedan por debajo', () => {
    expect(rankSortScore(rank(null, null))).toBeLessThan(rankSortScore(rank('IRON', 'IV')));
  });
});

describe('detectRankChange', () => {
  it('detecta ascenso de división', () => {
    const change = detectRankChange(rank('GOLD', 'IV'), rank('GOLD', 'III'));
    expect(change?.kind).toBe('promoted');
  });

  it('detecta descenso de división', () => {
    const change = detectRankChange(rank('GOLD', 'III'), rank('GOLD', 'IV'));
    expect(change?.kind).toBe('demoted');
  });

  it('detecta primer rango de la temporada', () => {
    const change = detectRankChange(rank(null, null), rank('IRON', 'IV'));
    expect(change?.kind).toBe('placed');
  });

  it('detecta pérdida de rango', () => {
    const change = detectRankChange(rank('GOLD', 'IV'), rank(null, null));
    expect(change?.kind).toBe('unranked');
  });

  it('no hay cambio entre el mismo rango', () => {
    expect(detectRankChange(rank('GOLD', 'IV'), rank('GOLD', 'IV'))).toBeNull();
  });
});
