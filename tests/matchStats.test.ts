import { describe, expect, it } from 'vitest';
import type { MatchDetails } from '../src/types/riot.js';
import {
  buildMatchReportPayload,
  extractMatchPerformance,
  isReportablePerformance,
  normalizeGameDuration,
  parseMatchReportPayload,
} from '../src/utils/matchStats.js';

function match(queueId: number, duration: number): MatchDetails {
  return {
    metadata: { matchId: 'LA1_123', participants: ['P1'] },
    info: {
      gameCreation: 1_700_000_000_000,
      gameDuration: duration,
      gameId: 123,
      gameMode: 'CLASSIC',
      gameType: 'RANKED_SOLO_5x5',
      gameVersion: '14.1.1',
      queueId,
      participants: [
        {
          puuid: 'P1',
          teamId: 100,
          championId: 103,
          win: true,
          kills: 10,
          deaths: 3,
          assists: 7,
          totalDamageDealtToChampions: 25000,
          visionScore: 30,
          totalMinionsKilled: 180,
          neutralMinionsKilled: 20,
        },
      ],
      teams: [],
    },
  };
}

describe('normalizeGameDuration', () => {
  it('normaliza milisegundos a segundos', () => {
    expect(normalizeGameDuration(1_800_000)).toBe(1800);
  });

  it('deja segundos intactos', () => {
    expect(normalizeGameDuration(1800)).toBe(1800);
  });
});

describe('extractMatchPerformance', () => {
  it('extrae estadísticas del participante', () => {
    const rendimiento = extractMatchPerformance(match(420, 1800), 'P1');
    expect(rendimiento).toMatchObject({
      matchId: 'LA1_123',
      queueId: 420,
      championId: 103,
      win: true,
      kills: 10,
      deaths: 3,
      assists: 7,
      cs: 200,
    });
  });

  it('devuelve null si el jugador no participó', () => {
    expect(extractMatchPerformance(match(420, 1800), 'OTRO')).toBeNull();
  });
});

describe('isReportablePerformance', () => {
  it('acepta solo clasificatorias con duración mínima', () => {
    expect(isReportablePerformance(extractMatchPerformance(match(420, 1800), 'P1')!)).toBe(true);
    expect(isReportablePerformance(extractMatchPerformance(match(450, 1800), 'P1')!)).toBe(false);
    expect(isReportablePerformance(extractMatchPerformance(match(420, 120), 'P1')!)).toBe(false);
  });
});

describe('ida y vuelta del payload', () => {
  it('serializa y parsea sin pérdida', () => {
    const rendimiento = extractMatchPerformance(match(420, 1800), 'P1')!;
    const payload = buildMatchReportPayload(
      { puuid: 'P1', gameName: 'Tester', tagLine: 'LA1' },
      rendimiento,
      { kind: 'win', count: 3 },
    );
    const parseado = parseMatchReportPayload(JSON.stringify(payload));
    expect(parseado.matchId).toBe('LA1_123');
    expect(parseado.riotId).toBe('Tester#LA1');
    expect(parseado.streak).toEqual({ kind: 'win', count: 3 });
  });

  it('rechaza payloads corruptos', () => {
    expect(() => parseMatchReportPayload('{"matchId":123}')).toThrow();
    expect(() => parseMatchReportPayload(null)).toThrow();
  });
});
