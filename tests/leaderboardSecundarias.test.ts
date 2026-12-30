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
