import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BotDatabase } from '../src/db/database.js';
import type { RankSnapshot } from '../src/types/riot.js';

// Pruebas de integración contra PostgreSQL real (Neon). Se omiten si no se define
// TEST_DATABASE_URL, para que `npm test` no requiera una base de datos activa.
// Ejecutar con: TEST_DATABASE_URL=postgresql://... npm test
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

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
  let cleanupPool: Pool;

  beforeAll(async () => {
    db = new BotDatabase(databaseUrl as string);
    await db.init();
    cleanupPool = new Pool({
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
    });
  });

  afterAll(async () => {
    await cleanupPool.query(
      `DELETE FROM match_reports WHERE puuid LIKE $1 OR discord_id LIKE $1`,
      [`%${suffix}%`],
    );
    await cleanupPool.query(
      `DELETE FROM linked_users WHERE discord_id LIKE $1 OR puuid LIKE $1`,
      [`%${suffix}%`],
    );
    await cleanupPool.end();
    await db.close();
  });

  it('guarda y recupera vínculos con rangos', async () => {
    const discordId = `dc-${suffix}`;
    const puuid = `pu-${suffix}`;
    await db.replaceLinkedAccount(
      { discordId, puuid, gameName: 'Amigo', tagLine: 'LA1' },
      [soloRank(puuid)],
      [`mt-${suffix}`],
      true,
    );

    const user = await db.getLinkedUserByDiscordId(discordId);
    expect(user?.gameName).toBe('Amigo');
    expect(user?.historyInitialized).toBe(true);
    expect((await db.getRankState(puuid, 'RANKED_SOLO_5x5'))?.tier).toBe('GOLD');
    expect((await db.getMatchReport(`mt-${suffix}`, puuid))?.status).toBe('baseline');
  });

  it('ciclo de reporte: pending → sent con reintentos', async () => {
    const discordId = `dc2-${suffix}`;
    const puuid = `pu2-${suffix}`;
    await db.replaceLinkedAccount(
      { discordId, puuid, gameName: 'B', tagLine: 'LA1' },
      [],
      [],
      false,
    );

    const matchId = `mt2-${suffix}`;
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
    const discordId = `dc3-${suffix}`;
    const puuid = `pu3-${suffix}`;
    await db.replaceLinkedAccount(
      { discordId, puuid, gameName: 'C', tagLine: 'LA1' },
      [],
      [],
      false,
    );

    await db.insertMatchReport({
      matchId: `mtA-${suffix}`,
      puuid,
      discordId,
      status: 'pending',
    });
    await db.updateMatchReportStats(`mtA-${suffix}`, puuid, {
      queueId: 420,
      championId: 103,
      win: true,
      playedAt: 100,
      payloadJson: null,
    });
    await db.insertMatchReport({
      matchId: `mtB-${suffix}`,
      puuid,
      discordId,
      status: 'pending',
    });

    const history = await db.listMatchHistory(puuid);
    expect(history).toHaveLength(1);
    expect(history[0]?.matchId).toBe(`mtA-${suffix}`);
  });

  it('caché persistente con expiración', async () => {
    const key = `cache-${suffix}`;
    await db.setCacheEntry(key, '{"v":1}', Date.now() + 60_000);
    expect((await db.getCacheEntry(key))?.valueJson).toBe('{"v":1}');

    await db.setCacheEntry(`${key}-old`, '"x"', Date.now() - 1000);
    expect(await db.deleteExpiredCache()).toBeGreaterThanOrEqual(1);
    expect(await db.getCacheEntry(`${key}-old`)).toBeNull();
  });
});
