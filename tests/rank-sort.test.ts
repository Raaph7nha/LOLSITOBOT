import { describe, expect, it } from 'vitest';
import { sanitizeMentions } from '../web/src/lib/format';
import { compareByQueue, compareRank, rankWinRate } from '../web/src/lib/rank';
import type { RankInfo } from '../web/src/types';

function rank(
  tier: string | null,
  division: string | null,
  lp = 0,
  wins = 0,
  losses = 0,
): RankInfo {
  return { tier, division, leaguePoints: lp, wins, losses, rank: tier ?? 'Sin clasificar' };
}

describe('compareRank: Elo real (tier → división → LP)', () => {
  it('ordena los tiers de mejor a peor (nombres en inglés)', () => {
    const order = [
      'CHALLENGER',
      'GRANDMASTER',
      'MASTER',
      'DIAMOND',
      'EMERALD',
      'PLATINUM',
      'GOLD',
      'SILVER',
      'BRONZE',
      'IRON',
    ];
    const scores = order.map((tier) => compareRank(rank(tier, 'I')));
    for (let i = 1; i < scores.length; i += 1) {
      expect(scores[i - 1]!).toBeGreaterThan(scores[i]!);
    }
  });

  it(' puntúa igual los tiers con nombres en español', () => {
    expect(compareRank(rank('Retador', null))).toBe(compareRank(rank('CHALLENGER', null)));
    expect(compareRank(rank('Gran Maestro', null))).toBe(compareRank(rank('GRANDMASTER', null)));
    expect(compareRank(rank('Maestro', null))).toBe(compareRank(rank('MASTER', null)));
    expect(compareRank(rank('Diamante', 'I'))).toBe(compareRank(rank('DIAMOND', 'I')));
    expect(compareRank(rank('Esmeralda', 'II'))).toBe(compareRank(rank('EMERALD', 'II')));
    expect(compareRank(rank('Platino', 'III'))).toBe(compareRank(rank('PLATINUM', 'III')));
    expect(compareRank(rank('Oro', 'IV'))).toBe(compareRank(rank('GOLD', 'IV')));
    expect(compareRank(rank('Plata', 'I'))).toBe(compareRank(rank('SILVER', 'I')));
    expect(compareRank(rank('Bronce', 'II'))).toBe(compareRank(rank('BRONZE', 'II')));
    expect(compareRank(rank('Hierro', 'III'))).toBe(compareRank(rank('IRON', 'III')));
  });

  it('ordena las divisiones I > II > III > IV dentro del mismo tier', () => {
    const scores = ['I', 'II', 'III', 'IV'].map((division) =>
      compareRank(rank('GOLD', division, 50)),
    );
    for (let i = 1; i < scores.length; i += 1) {
      expect(scores[i - 1]!).toBeGreaterThan(scores[i]!);
    }
  });

  it('a igualdad de tier/división gana más LP', () => {
    expect(compareRank(rank('GOLD', 'II', 75))).toBeGreaterThan(
      compareRank(rank('GOLD', 'II', 10)),
    );
    // Iron 90 LP NO puede ganarle a Platino 10 LP (bug del filtro por LP suelto).
    expect(compareRank(rank('PLATINUM', 'IV', 10))).toBeGreaterThan(
      compareRank(rank('IRON', 'IV', 90)),
    );
  });

  it('los apex (MASTER+) ignoran la división y superan a DIAMOND I', () => {
    expect(compareRank(rank('MASTER', 'I', 20))).toBe(compareRank(rank('MASTER', 'IV', 20)));
    expect(compareRank(rank('Maestro', 'III', 5))).toBeGreaterThan(
      compareRank(rank('DIAMOND', 'I', 999)),
    );
  });

  it('unranked (null) puntúa 0 y queda por debajo de IRON', () => {
    expect(compareRank(null)).toBe(0);
    expect(compareRank(rank(null, null))).toBe(0);
    expect(compareRank(rank('IRON', 'IV', 0))).toBeGreaterThan(0);
  });

  it('rankWinRate calcula el porcentaje de victorias', () => {
    expect(rankWinRate(rank('GOLD', 'II', 0, 30, 20))).toBeCloseTo(0.6);
    expect(rankWinRate(rank('GOLD', 'II', 0, 0, 0))).toBe(-1);
    expect(rankWinRate(null)).toBe(-1);
  });
});

describe('compareByQueue: desempates por winrate, partidas y Riot ID', () => {
  it('a igual Elo gana el mejor winrate', () => {
    const a = { rank: rank('GOLD', 'II', 50, 30, 30), riotId: 'A#1' }; // WR 0.50
    const b = { rank: rank('GOLD', 'II', 50, 40, 20), riotId: 'B#1' }; // WR 0.667
    // compareByQueue(x, y) < 0 ⇔ x queda antes que y: b (mejor WR) manda.
    expect(compareByQueue(a, b)).toBeGreaterThan(0);
    expect(compareByQueue(b, a)).toBeLessThan(0);
  });

  it('a igual winrate gana quien más partidas tiene', () => {
    // 10V-5D y 2V-1D comparten winrate (0.667): mandan las 15 partidas.
    const c = { rank: rank('GOLD', 'II', 50, 10, 5), riotId: 'C#1' };
    const d = { rank: rank('GOLD', 'II', 50, 2, 1), riotId: 'D#1' };
    expect(compareByQueue(c, d)).toBeLessThan(0);
  });

  it('desempate final por Riot ID (orden estable A-Z)', () => {
    const e = { rank: rank('GOLD', 'II', 50, 10, 10), riotId: 'Zed#LA1' };
    const f = { rank: rank('GOLD', 'II', 50, 10, 10), riotId: 'Ahri#LA1' };
    expect(compareByQueue(e, f)).toBeGreaterThan(0);
  });

  it('unranked queda siempre al final de la cola', () => {
    const ranked = { rank: rank('IRON', 'IV', 1), riotId: 'Hierro#LA1' };
    const unranked = { rank: null, riotId: 'SinElo#LA1' };
    expect(compareByQueue(unranked, ranked)).toBeGreaterThan(0);
  });
});

describe('sanitizeMentions', () => {
  it('sustituye menciones crudas por @usuario cuando no resuelven', () => {
    expect(sanitizeMentions('mira a <@1557880079407906909> y <@!999>')).toBe(
      'mira a @usuario y @usuario',
    );
  });

  it('usa el nombre resuelto para la mención del propio autor', () => {
    expect(
      sanitizeMentions('<@123> terminó la partida', {
        discordId: '123',
        displayName: 'Rafa',
      }),
    ).toBe('@Rafa terminó la partida');
  });

  it('deja el texto intacto y tolera null/undefined', () => {
    expect(sanitizeMentions('sin menciones')).toBe('sin menciones');
    expect(sanitizeMentions(null)).toBeNull();
    expect(sanitizeMentions(undefined)).toBeNull();
  });
});