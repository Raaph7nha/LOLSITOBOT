import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pruebas del fix de la FK `rank_state_puuid_fkey`: `rank_state` ya NO tiene
 * clave foránea a `linked_users(puuid)` (el PUID de las cuentas secundarias
 * vive en `lol_secondary_puuid`), la migración idempotente la elimina al
 * arrancar y la limpieza en cascada se hace explícita
 * (`borrarRankStatesDePuids` en `unlinkAccount`/`replaceLinkedAccount`).
 *
 * Mock de `pg` antes de importar `database.ts`: captura cada consulta para
 * verificar SQL, parámetros y ORDEN de escritura sin base de datos real.
 */
const { consultas } = vi.hoisted(() => ({
  consultas: [] as Array<{ sql: string; params?: unknown[] }>,
}));

vi.mock('pg', () => {
  class PoolFake {
    async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number }> {
      consultas.push({ sql, params });
      // SELECT de linked_users: fila completa del miembro con secundaria
      // (solo se devuelve para la prueba de unlinkAccount).
      if (sql.startsWith('SELECT') && sql.includes('linked_users')) {
        return { rows: [filaUsuarioFake()], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
    async connect(): Promise<{
      query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>;
      release: () => void;
    }> {
      return {
        query: async (sql: string, params?: unknown[]) => {
          consultas.push({ sql, params });
          return { rows: [], rowCount: 1 };
        },
        release: () => undefined,
      };
    }
    async end(): Promise<void> {}
  }
  return {
    Pool: PoolFake,
    types: { builtins: { INT8: 20 }, setTypeParser: () => undefined },
  };
});

import { BotDatabase } from '../src/db/database.js';

/** Fila cruda de linked_users con cuenta principal + secundaria. */
function filaUsuarioFake() {
  return {
    discord_id: 'd-1',
    puuid: 'pu-principal',
    game_name: 'Principal',
    tag_line: 'LA1',
    history_initialized: 1,
    linked_at: '2026-01-01T00:00:00.000Z',
    linked_by_discord_id: null,
    link_dm_notified_at: null,
    alert_mode: 'normal',
    valorant_riot_id: null,
    valorant_puuid: null,
    valorant_enabled: 0,
    lol_secondary_puuid: 'pu-secundaria',
    lol_secondary_game_name: 'Secundaria',
    lol_secondary_tag_line: 'ULG',
  };
}

beforeEach(() => {
  consultas.length = 0;
  vi.restoreAllMocks();
});

const db = new BotDatabase('postgresql://fake');

describe('migración idempotente de la FK rank_state_puuid_fkey', () => {
  it('init() elimina la FK obsoleta con IF EXISTS (seguro de repetir)', async () => {
    await db.init();
    const esquema = consultas.find((consulta) => consulta.sql.includes('CREATE TABLE IF NOT EXISTS rank_state'));
    expect(esquema).toBeDefined();
    // La migración va en el mismo SCHEMA_SQL: ALTER ... DROP CONSTRAINT IF EXISTS.
    expect(esquema?.sql).toContain('ALTER TABLE rank_state DROP CONSTRAINT IF EXISTS rank_state_puuid_fkey');
    // La definición nueva ya no declara la FK (bases nuevas nacen sin ella).
    const definicion = esquema?.sql.slice(
      esquema.sql.indexOf('CREATE TABLE IF NOT EXISTS rank_state'),
      esquema.sql.indexOf('queue_type TEXT NOT NULL', esquema.sql.indexOf('CREATE TABLE IF NOT EXISTS rank_state')),
    );
    expect(definicion).not.toContain('REFERENCES linked_users');
  });
});

describe('saveRankState con cuentas secundarias', () => {
  it('hace upsert del rank_state con el PUID de la secundaria (sin FK que lo rechace)', async () => {
    await db.saveRankState({
      puuid: 'pu-secundaria',
      queueType: 'RANKED_SOLO_5x5',
      tier: 'MASTER',
      division: null,
      leaguePoints: 223,
      wins: 5,
      losses: 2,
    });
    expect(consultas).toHaveLength(1);
    expect(consultas[0]?.sql).toContain('INSERT INTO rank_state');
    expect(consultas[0]?.sql).toContain('ON CONFLICT');
    expect(consultas[0]?.params?.[0]).toBe('pu-secundaria');
  });
});

describe('borrarRankStatesDePuids (limpieza explícita en lugar de la FK)', () => {
  it('ignora PUIDs null/vacíos y borra el resto con ANY($1)', async () => {
    await db.borrarRankStatesDePuids(['pu-a', null, '', 'pu-b']);
    expect(consultas).toHaveLength(1);
    expect(consultas[0]?.sql).toContain('DELETE FROM rank_state WHERE puuid = ANY($1::text[])');
    expect(consultas[0]?.params).toEqual([['pu-a', 'pu-b']]);
  });

  it('sin PUIDs válidos no emite ninguna consulta', async () => {
    await db.borrarRankStatesDePuids([null, '']);
    expect(consultas).toHaveLength(0);
  });
});

describe('unlinkAccount limpia el rank_state antes de borrar el vínculo', () => {
  it('borra el rank_state principal y el de la secundaria ANTES de borrar linked_users', async () => {
    await db.unlinkAccount('d-1');

    const orden = consultas.map((consulta) => consulta.sql.trim().split('\n')[0]);
    // Orden esperado: SELECT del vínculo → DELETE rank_state → DELETE match_reports → DELETE linked_users.
    expect(orden[0]).toContain('SELECT');
    const indiceRankState = consultas.findIndex((consulta) => consulta.sql.includes('DELETE FROM rank_state'));
    const indiceMatchReports = consultas.findIndex((consulta) => consulta.sql.includes('DELETE FROM match_reports'));
    const indiceLinkedUsers = consultas.findIndex((consulta) => consulta.sql.includes('DELETE FROM linked_users'));
    expect(indiceRankState).toBeGreaterThan(0);
    expect(indiceRankState).toBeLessThan(indiceMatchReports);
    expect(indiceMatchReports).toBeLessThan(indiceLinkedUsers);

    // El DELETE lleva AMBOS PUIDs (principal + secundaria).
    const borradoRank = consultas[indiceRankState];
    expect(borradoRank?.params).toEqual([['pu-principal', 'pu-secundaria']]);
  });

  it('miembro inexistente: devuelve null y no borra nada', async () => {
    const dbSin = new BotDatabase('postgresql://fake');
    vi.spyOn(dbSin, 'getLinkedAccountByDiscordId').mockResolvedValue(null);
    const resultado = await dbSin.unlinkAccount('no-existe');
    expect(resultado).toBeNull();
    expect(consultas.some((consulta) => consulta.sql.includes('DELETE FROM rank_state'))).toBe(false);
  });
});
