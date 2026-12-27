import { describe, expect, it } from 'vitest';
import type { MatchDetails } from '../src/types/riot.js';
import { computeDuoStats, getDuoVerdict } from '../src/utils/duo.js';

function match(puuidA: string, puuidB: string, winA: boolean, sameTeam = true): MatchDetails {
  return {
    metadata: { matchId: 'M', participants: [puuidA, puuidB] },
    info: {
      gameCreation: 0,
      gameDuration: 1800,
      gameId: 1,
      gameMode: 'CLASSIC',
      gameType: 'RANKED_SOLO_5x5',
      gameVersion: '14.1.1',
      queueId: 420,
      participants: [
        {
          puuid: puuidA,
          teamId: sameTeam ? 100 : 200,
          championId: 1,
          win: winA,
          kills: 5,
          deaths: 2,
          assists: 5,
          totalDamageDealtToChampions: 20000,
          visionScore: 20,
        },
        {
          puuid: puuidB,
          teamId: sameTeam ? 100 : 999,
          championId: 2,
          win: winA,
          kills: 3,
          deaths: 3,
          assists: 8,
          totalDamageDealtToChampions: 15000,
          visionScore: 40,
        },
      ],
      teams: [],
    },
  };
}

describe('computeDuoStats', () => {
  it('solo cuenta partidas en el mismo equipo', () => {
    const stats = computeDuoStats(
      [match('A', 'B', true), match('A', 'B', false, false)],
      'A',
      'B',
    );
    expect(stats.games).toBe(1);
    expect(stats.wins).toBe(1);
    expect(stats.losses).toBe(0);
  });

  it('calcula winrate y KDA combinado', () => {
    const stats = computeDuoStats([match('A', 'B', true), match('A', 'B', false)], 'A', 'B');
    expect(stats.games).toBe(2);
    expect(stats.winRate).toBeCloseTo(0.5);
    // Por partida: (5+5+3+8) / max(1, 2+3) = 21/5 = 4.2; promedio de dos iguales = 4.2
    expect(stats.combinedKda).toBeCloseTo(4.2);
  });

  it('sin partidas devuelve nulls', () => {
    const stats = computeDuoStats([], 'A', 'B');
    expect(stats.games).toBe(0);
    expect(stats.winRate).toBeNull();
    expect(stats.combinedKda).toBeNull();
  });
});

describe('getDuoVerdict', () => {
  it('sin partidas da química por estrenar', () => {
    expect(getDuoVerdict({ games: 0, wins: 0, losses: 0, winRate: null, combinedKda: null }).title).toBe(
      'Química por estrenar',
    );
  });

  it('winrate alto es dúo de oro', () => {
    const veredicto = getDuoVerdict({
      games: 10,
      wins: 8,
      losses: 2,
      winRate: 0.8,
      combinedKda: 4,
    });
    expect(veredicto.title).toBe('Dúo de oro');
  });

  it('winrate bajo son dúos malditos', () => {
    const veredicto = getDuoVerdict({
      games: 10,
      wins: 2,
      losses: 8,
      winRate: 0.2,
      combinedKda: 1,
    });
    expect(veredicto.title).toBe('Dúos malditos');
  });
});
