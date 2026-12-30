import { describe, expect, it } from 'vitest';
import { buildLeaderboardRows } from '../src/web/apiRoutes.js';
import type { WebContext } from '../src/web/context.js';
import type { AppConfig } from '../src/config/env.js';
import type { AppServices } from '../src/services/index.js';
import type { RankSnapshot } from '../src/types/riot.js';

/**
 * Pruebas del ranking web (`buildLeaderboardRows`) con cuentas LoL
 * principales Y secundarias: las secundarias (`lol_secondary_*`) deben
 * aparecer como filas etiquetadas con su propio Riot ID y rango de
 * `rank_state` (caso real: `ULG TuSalvador#ULG`, Maestro 223 LP, que antes
 * no aparecía en el portal).
 */

const PUID_PRINCIPAL = 'pu-principal-0001';
const PUID_SECUNDARIA = 'pu-secundaria-0002';

function rank(
  puuid: string,
  queueType: string,
  /** Tier de Riot tal cual se guarda en `rank_state` (p. ej. `MASTER`). */
  tier: string,
  leaguePoints: number,
): RankSnapshot {
  return {
    puuid,
    queueType,
    tier,
    division: tier === 'MASTER' ? null : 'I',
    leaguePoints,
    wins: 100,
    losses: 80,
  };
}

interface OpcionesFake {
  secundarias?: Array<{
    discordId: string;
    puuid: string;
    gameName: string;
    tagLine: string;
  }>;
  ranksSecundaria?: RankSnapshot[];
}

function crearCtx(opciones: OpcionesFake = {}): WebContext {
  const database = {
    listLinkedUsers: async () => [
      {
        discordId: 'discord-1',
        puuid: PUID_PRINCIPAL,
        gameName: 'YisusPrincipal',
        tagLine: 'LIGOLEYEN',
      },
    ],
    listRankStates: async (queueType: string) => {
      if (queueType === 'RANKED_SOLO_5x5') {
        return [
          rank(PUID_PRINCIPAL, queueType, 'PLATINUM', 45),
          ...(opciones.ranksSecundaria ?? []),
        ];
      }
      return [];
    },
    listLatestRoastsPerUser: async () => [],
    listMatchHistory: async () => [],
    listEventBannersByHashes: async () => new Map(),
    listLolSecondaryAccounts: async () =>
      opciones.secundarias ?? [
        {
          discordId: 'discord-1',
          puuid: PUID_SECUNDARIA,
          gameName: 'ULG TuSalvador',
          tagLine: 'ULG',
        },
      ],
  };
  const ddragon = {
    getChampionCatalog: async () => ({ byKey: new Map() }),
  };
  return {
    config: {} as AppConfig,
    services: { database, ddragon } as unknown as AppServices,
    client: null,
  };
}

describe('ranking web con cuentas secundarias', () => {
  it('incluye la cuenta secundaria como fila propia con su Riot ID y rango', async () => {
    const filas = await buildLeaderboardRows(
      crearCtx({
        ranksSecundaria: [rank(PUID_SECUNDARIA, 'RANKED_SOLO_5x5', 'MASTER', 223)],
      }),
    );

    expect(filas).toHaveLength(2);

    // La secundaria (Maestro 223 LP) ordena primero que la principal (Platino).
    const secundaria = filas.find((fila) => fila.cuenta === 'secundaria');
    const principal = filas.find((fila) => fila.cuenta === 'principal');
    expect(secundaria).toBeDefined();
    expect(principal).toBeDefined();
    expect(secundaria?.riotId).toBe('ULG TuSalvador#ULG');
    expect(secundaria?.discordId).toBe('discord-1');
    expect(secundaria?.solo?.tier).toBe('MASTER');
    expect(secundaria?.solo?.leaguePoints).toBe(223);
    expect(principal?.riotId).toBe('YisusPrincipal#LIGOLEYEN');
    expect(filas[0]?.cuenta).toBe('secundaria');
  });

  it('la secundaria sin rank_state todavía aparece (no se descarta por estar sin rango)', async () => {
    const filas = await buildLeaderboardRows(crearCtx({ ranksSecundaria: [] }));
    const secundaria = filas.find((fila) => fila.cuenta === 'secundaria');
    expect(secundaria).toBeDefined();
    expect(secundaria?.riotId).toBe('ULG TuSalvador#ULG');
    expect(secundaria?.solo).toBeNull();
    expect(secundaria?.flex).toBeNull();
  });

  it('excluye una secundaria cuyo PUID coincide con el principal (dedup defensivo)', async () => {
    const filas = await buildLeaderboardRows(
      crearCtx({
        secundarias: [
          {
            discordId: 'discord-1',
            puuid: PUID_PRINCIPAL, // mismo PUID = ya es la principal
            gameName: 'Duplicada',
            tagLine: 'ULG',
          },
        ],
      }),
    );
    expect(filas).toHaveLength(1);
    expect(filas[0]?.cuenta).toBe('principal');
    expect(filas.some((fila) => fila.riotId === 'Duplicada#ULG')).toBe(false);
  });

  it('sin secundarias el ranking queda exactamente igual que antes', async () => {
    const filas = await buildLeaderboardRows(crearCtx({ secundarias: [] }));
    expect(filas).toHaveLength(1);
    expect(filas[0]?.riotId).toBe('YisusPrincipal#LIGOLEYEN');
    expect(filas[0]?.cuenta).toBe('principal');
  });

  it('varias secundarias de distintos miembros conviven con sus principales', async () => {
    const filas = await buildLeaderboardRows(
      crearCtx({
        secundarias: [
          { discordId: 'discord-1', puuid: PUID_SECUNDARIA, gameName: 'ULG TuSalvador', tagLine: 'ULG' },
          { discordId: 'discord-2', puuid: 'pu-otra-0003', gameName: 'OtraCuenta', tagLine: 'OTRA' },
        ],
        ranksSecundaria: [rank(PUID_SECUNDARIA, 'RANKED_SOLO_5x5', 'MASTER', 223)],
      }),
    );
    expect(filas).toHaveLength(3);
    expect(filas.filter((fila) => fila.cuenta === 'secundaria')).toHaveLength(2);
    // La sin rango (OtraCuenta) queda al final.
    expect(filas[filas.length - 1]?.riotId).toBe('OtraCuenta#OTRA');
  });
});

// ── Deduplicación y posición oficial ─────────────────────────────────────────

interface CandidatoDedup {
  discordId: string;
  puuid: string;
  gameName: string;
  tagLine: string;
}

/** Fake configurable para las pruebas de deduplicación/posición. */
function crearCtxDedup(opciones: {
  principales: CandidatoDedup[];
  secundarias?: CandidatoDedup[];
  ranksSolo?: RankSnapshot[];
}) {
  const database = {
    listLinkedUsers: async () => opciones.principales,
    listRankStates: async (queueType: string) =>
      queueType === 'RANKED_SOLO_5x5' ? (opciones.ranksSolo ?? []) : [],
    listLatestRoastsPerUser: async () => [],
    listMatchHistory: async () => [],
    listEventBannersByHashes: async () => new Map(),
    listLolSecondaryAccounts: async () => opciones.secundarias ?? [],
  };
  const ddragon = { getChampionCatalog: async () => ({ byKey: new Map() }) };
  return {
    config: {} as never,
    services: { database, ddragon } as unknown as import('../src/services/index.js').AppServices,
    client: null,
  } as unknown as WebContext;
}

describe('deduplicación del ranking (puuid + Riot ID normalizado)', () => {
  it('deduplica por PUID: una secundaria con el PUID de una cuenta principal no se duplica', async () => {
    const filas = await buildLeaderboardRows(
      crearCtxDedup({
        principales: [
          { discordId: 'd1', puuid: 'p1', gameName: 'AAA', tagLine: 'x' },
          { discordId: 'd2', puuid: 'p2', gameName: 'BBB', tagLine: 'y' },
        ],
        secundarias: [
          // Misma cuenta que la principal de d1 (puuid p1): no debe duplicarse.
          { discordId: 'd2', puuid: 'p1', gameName: 'Duplicada', tagLine: 'z' },
        ],
      }),
    );
    expect(filas).toHaveLength(2);
    expect(filas.some((fila) => fila.riotId === 'Duplicada#z')).toBe(false);
    expect(filas.every((fila) => fila.cuenta === 'principal')).toBe(true);
  });

  it('deduplica por Riot ID normalizado: la misma cuenta con mayúsculas/espacios distintos sale una sola vez', async () => {
    const filas = await buildLeaderboardRows(
      crearCtxDedup({
        principales: [
          { discordId: 'd1', puuid: 'p1', gameName: 'KtadorDKalista', tagLine: 'x ZOE' },
        ],
        secundarias: [
          // Mismo Riot ID con mayúsculas/espacios distintos (puuid distinto):
          // es la MISMA cuenta y no puede repetir la fila.
          { discordId: 'd2', puuid: 'p2', gameName: 'ktadordkalista', tagLine: 'x  zoe' },
        ],
      }),
    );
    expect(filas).toHaveLength(1);
    // Gana la fila principal (prioridad determinista principal > secundaria).
    expect(filas[0]?.cuenta).toBe('principal');
    expect(filas[0]?.riotId).toBe('KtadorDKalista#x ZOE');
  });

  it('la deduplicación no elimina cuentas distintas con nombres parecidos', async () => {
    const filas = await buildLeaderboardRows(
      crearCtxDedup({
        principales: [
          { discordId: 'd1', puuid: 'p1', gameName: 'KtadorDKalista', tagLine: 'x ZOE' },
          { discordId: 'd2', puuid: 'p2', gameName: 'KtadorDKalista', tagLine: 'OTRO' },
        ],
      }),
    );
    // Mismo nombre pero TAG distinto = cuentas distintas: ambas filas quedan.
    expect(filas).toHaveLength(2);
  });
});

describe('posición oficial (#) determinista tras ordenar', () => {
  it('asigna posiciones 1..N después de ordenar (con rango primero, sin rango al final)', async () => {
    const ctx = crearCtxDedup({
      principales: [
        { discordId: 'd1', puuid: 'p1', gameName: 'Platino', tagLine: 'x' },
        { discordId: 'd2', puuid: 'p2', gameName: 'Maestro', tagLine: 'y' },
        { discordId: 'd3', puuid: 'p3', gameName: 'SinRango', tagLine: 'z' },
      ],
      secundarias: [
        { discordId: 'd3', puuid: 'p4', gameName: 'SecundariaSinRango', tagLine: 'w' },
      ],
      ranksSolo: [
        rank('p1', 'RANKED_SOLO_5x5', 'PLATINUM', 45),
        rank('p2', 'RANKED_SOLO_5x5', 'MASTER', 223),
      ],
    });

    const filas = await buildLeaderboardRows(ctx);
    expect(filas).toHaveLength(4);

    // Orden determinista: Maestro (MASTER 223) → Platino → sin rango (alfabético).
    expect(filas.map((fila) => fila.riotId)).toEqual([
      'Maestro#y',
      'Platino#x',
      'SecundariaSinRango#w',
      'SinRango#z',
    ]);
    // Posiciones 1..N consecutivas y alineadas con el orden.
    expect(filas.map((fila) => fila.posicion)).toEqual([1, 2, 3, 4]);
    // La secundaria sin rango queda con su posición y `solo` null (Sin clasificar).
    const secundaria = filas.find((fila) => fila.cuenta === 'secundaria');
    expect(secundaria?.solo).toBeNull();
    expect(secundaria?.posicion).toBe(3);
  });

  it('dos pasadas consecutivas producen el mismo orden y las mismas posiciones', async () => {
    const crear = () =>
      crearCtxDedup({
        principales: [
          { discordId: 'd1', puuid: 'p1', gameName: 'B', tagLine: 'x' },
          { discordId: 'd2', puuid: 'p2', gameName: 'A', tagLine: 'y' },
        ],
        ranksSolo: [
          rank('p1', 'RANKED_SOLO_5x5', 'GOLD', 10),
          rank('p2', 'RANKED_SOLO_5x5', 'GOLD', 80),
        ],
      });
    const primera = await buildLeaderboardRows(crear());
    const segunda = await buildLeaderboardRows(crear());
    expect(primera.map((fila) => [fila.riotId, fila.posicion])).toEqual(
      segunda.map((fila) => [fila.riotId, fila.posicion]),
    );
    // Mayor score primero: A#y (80 LP) antes que B#x (10 LP) en GOLD.
    expect(primera[0]?.riotId).toBe('A#y');
    expect(primera[0]?.posicion).toBe(1);
  });
});
