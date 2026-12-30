import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BotDatabase } from '../src/db/database.js';
import type { RankSnapshot } from '../src/types/riot.js';

// Pruebas de integración contra PostgreSQL real (Neon). Se omiten si no se define
// TEST_DATABASE_URL, para que `npm test` no requiera una base de datos activa.
// Ejecutar con: TEST_DATABASE_URL=postgresql://... npm test
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

const sufijo = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

function soloRank(puuid: string): RankSnapshot {
  return {
    puuid,
    queueType: 'RANKED_SOLO_5x5',
    tier: 'GOLD',
    division: 'II',
    leaguePoints: 42,
    wins: 10,
    losses: 8,
  };
}

describeDb('BotDatabase (integración PostgreSQL)', () => {
  let db: BotDatabase;
  let poolLimpieza: Pool;

  beforeAll(async () => {
    db = new BotDatabase(databaseUrl as string);
    await db.init();
    poolLimpieza = new Pool({
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
    });
  });

  afterAll(async () => {
    await poolLimpieza.query(
      `DELETE FROM match_reports WHERE puuid LIKE $1 OR discord_id LIKE $1`,
      [`%${sufijo}%`],
    );
    await poolLimpieza.query(
      `DELETE FROM linked_users WHERE discord_id LIKE $1 OR puuid LIKE $1`,
      [`%${sufijo}%`],
    );
    // valorant_role_sync no tiene FK en cascada: se limpia explícitamente.
    await poolLimpieza.query(`DELETE FROM valorant_role_sync WHERE discord_id LIKE $1`, [
      `%${sufijo}%`,
    ]);
    await poolLimpieza.end();
    await db.close();
  });

  it('guarda y recupera vínculos con rangos', async () => {
    const discordId = `dc-${sufijo}`;
    const puuid = `pu-${sufijo}`;
    await db.replaceLinkedAccount(
      { discordId, puuid, gameName: 'Amigo', tagLine: 'LA1' },
      [soloRank(puuid)],
      [`mt-${sufijo}`],
      true,
    );

    const user = await db.getLinkedUserByDiscordId(discordId);
    expect(user?.gameName).toBe('Amigo');
    expect(user?.historialInitialized).toBe(true);
    expect((await db.getRankState(puuid, 'RANKED_SOLO_5x5'))?.tier).toBe('GOLD');
    expect((await db.getMatchReport(`mt-${sufijo}`, puuid))?.status).toBe('baseline');
  });

  it('ciclo de reporte: pending → sent con reintentos', async () => {
    const discordId = `dc2-${sufijo}`;
    const puuid = `pu2-${sufijo}`;
    await db.replaceLinkedAccount(
      { discordId, puuid, gameName: 'B', tagLine: 'LA1' },
      [],
      [],
      false,
    );

    const matchId = `mt2-${sufijo}`;
    expect(
      await db.insertMatchReport({
        matchId,
        puuid,
        discordId,
        status: 'pending',
        payloadJson: '{}',
      }),
    ).toBe(true);
    // ON CONFLICT DO NOTHING: la segunda inserción no duplica.
    expect(
      await db.insertMatchReport({ matchId, puuid, discordId, status: 'pending' }),
    ).toBe(false);

    await db.markMatchReportFailed(matchId, puuid, 'boom');
    expect((await db.getMatchReport(matchId, puuid))?.attempts).toBe(1);
    expect((await db.getMatchReport(matchId, puuid))?.lastError).toBe('boom');

    await db.markMatchReportSent(matchId, puuid);
    expect((await db.getMatchReport(matchId, puuid))?.status).toBe('sent');
    expect(await db.listPendingMatchReports(puuid)).toHaveLength(0);
  });

  it('historial de rachas solo con resultados conocidos', async () => {
    const discordId = `dc3-${sufijo}`;
    const puuid = `pu3-${sufijo}`;
    await db.replaceLinkedAccount(
      { discordId, puuid, gameName: 'C', tagLine: 'LA1' },
      [],
      [],
      false,
    );

    await db.insertMatchReport({
      matchId: `mtA-${sufijo}`,
      puuid,
      discordId,
      status: 'pending',
    });
    await db.updateMatchReportStats(`mtA-${sufijo}`, puuid, {
      queueId: 420,
      championId: 103,
      win: true,
      playedAt: 100,
      payloadJson: null,
    });
    await db.insertMatchReport({
      matchId: `mtB-${sufijo}`,
      puuid,
      discordId,
      status: 'pending',
    });

    const historial = await db.listMatchHistory(puuid);
    expect(historial).toHaveLength(1);
    expect(historial[0]?.matchId).toBe(`mtA-${sufijo}`);
  });

  it('caché persistente con expiración', async () => {
    const key = `cache-${sufijo}`;
    await db.setCacheEntry(key, '{"v":1}', Date.now() + 60_000);
    expect((await db.getCacheEntry(key))?.valueJson).toBe('{"v":1}');

    await db.setCacheEntry(`${key}-old`, '"x"', Date.now() - 1000);
    expect(await db.deleteExpiredCache()).toBeGreaterThanOrEqual(1);
    expect(await db.getCacheEntry(`${key}-old`)).toBeNull();
  });

  it('estado de sincronización de roles de VALORANT: upsert parcial + candidatos', async () => {
    const discordId = `dc-roles-${sufijo}`;
    const puuid = `pu-roles-${sufijo}`;
    await db.replaceLinkedAccount(
      { discordId, puuid, gameName: 'Roles', tagLine: 'LA1' },
      [],
      [],
      false,
    );
    // El worker solo toma cuentas con opt-in de VALORANT.
    await db.setValorantEnabled(discordId, true);

    // Sin sincronización previa: null y candidata (nunca sincronizada).
    expect(await db.getValorantRoleSync(discordId)).toBeNull();
    const hace6h = new Date(Date.now() - 6 * 3_600_000).toISOString();
    expect(await db.listValorantRoleSyncCandidates(10, hace6h)).toContain(discordId);

    // Upsert parcial: solo el rango se escribe; el agente conserva su valor.
    const ahora = new Date().toISOString();
    await db.saveValorantRoleSync(discordId, {
      rankSyncedAt: ahora,
      lastRankTier: 'Platinum 2',
    });
    await db.saveValorantRoleSync(discordId, {
      agentSyncedAt: ahora,
      lastAgent: 'Jett',
    });
    const sync = await db.getValorantRoleSync(discordId);
    expect(sync?.rankSyncedAt).toBe(ahora);
    expect(sync?.agentSyncedAt).toBe(ahora);
    expect(sync?.lastRankTier).toBe('Platinum 2');
    expect(sync?.lastAgent).toBe('Jett');

    // Sincronización vigente (reciente): ya NO es candidata.
    expect(await db.listValorantRoleSyncCandidates(10, ahora)).not.toContain(discordId);

    // Sincronización vencida (anterior a la ventana): vuelve a ser candidata.
    expect(await db.listValorantRoleSyncCandidates(10, new Date(Date.now() + 1_000).toISOString())).toContain(
      discordId,
    );
  });

  it('listLinkedDiscordIds cubre a los vinculados de LoL y/o VALORANT (filtro multi-juego)', async () => {
    const lolId = `dc-lol-${sufijo}`;
    const valId = `dc-val-${sufijo}`;
    const ambosId = `dc-ambos-${sufijo}`;

    // Solo LoL (fila con puuid/game_name).
    await db.replaceLinkedAccount(
      { discordId: lolId, puuid: `pu-lol-${sufijo}`, gameName: 'Lol', tagLine: 'LA1' },
      [],
      [],
      false,
    );
    // Solo VALORANT (fila con los campos de LoL a NULL + valorant_enabled = TRUE).
    await db.upsertValorantOnlyAccount(valId, 'Val#LA1', `pu-val-${sufijo}`);
    // Ambos: cuenta principal de LoL + cuenta de VALORANT propia.
    await db.replaceLinkedAccount(
      { discordId: ambosId, puuid: `pu-ambos-${sufijo}`, gameName: 'Ambos', tagLine: 'LA1' },
      [],
      [],
      false,
    );
    await db.upsertValorantOnlyAccount(ambosId, 'AmbosVal#LA1', `pu-ambos-val-${sufijo}`);

    const vinculados = new Set(await db.listLinkedDiscordIds());
    expect(vinculados).toContain(lolId);
    expect(vinculados).toContain(valId);
    expect(vinculados).toContain(ambosId);
    // Un miembro sin fila no aparece.
    expect(vinculados.has(`dc-nadie-${sufijo}`)).toBe(false);
  });

  it('rank_state guarda rangos de cuentas secundarias sin viola la FK y unlinkAccount los limpia', async () => {
    const discordId = `dc-sec-${sufijo}`;
    const puuidPrincipal = `pu-principal-${sufijo}`;
    const puuidSecundaria = `pu-secundaria-${sufijo}`;

    await db.replaceLinkedAccount(
      { discordId, puuid: puuidPrincipal, gameName: 'Principal', tagLine: 'LA1' },
      [],
      [],
      false,
    );
    await db.upsertLolSecondaryAccount(discordId, puuidSecundaria, 'Secundaria', 'ULG');

    // El rank_state de la SECUNDARIA no debe violar la FK (antes: 23503
    // `rank_state_puuid_fkey`, porque su PUID vive en `lol_secondary_puuid`,
    // no en `linked_users.puuid`).
    await db.saveRankState({
      puuid: puuidSecundaria,
      queueType: 'RANKED_SOLO_5x5',
      tier: 'MASTER',
      division: null,
      leaguePoints: 223,
      wins: 5,
      losses: 2,
    });
    const guardado = await db.getRankState(puuidSecundaria, 'RANKED_SOLO_5x5');
    expect(guardado?.tier).toBe('MASTER');
    expect(guardado?.leaguePoints).toBe(223);

    // unlinkAccount limpia el rank_state de AMBOS slots (la FK ya no cascada:
    // la limpieza es explícita vía borrarRankStatesDePuids).
    await db.unlinkAccount(discordId);
    expect(await db.getRankState(puuidSecundaria, 'RANKED_SOLO_5x5')).toBeNull();
    expect(await db.getRankState(puuidPrincipal, 'RANKED_SOLO_5x5')).toBeNull();
  });
});
