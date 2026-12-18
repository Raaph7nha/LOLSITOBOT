import { Pool, types } from 'pg';
import type { LinkedUser, MatchReportRow, MatchReportStatus } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';

// node-postgres devuelve INT8 (BIGINT) como string para no perder precisión.
// Nuestras columnas BIGINT son marcas de tiempo Unix (ms), seguras como number.
types.setTypeParser(types.builtins.INT8, (value: string) => Number(value));

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS linked_users (
  discord_id TEXT PRIMARY KEY,
  puuid TEXT NOT NULL UNIQUE,
  game_name TEXT NOT NULL,
  tag_line TEXT NOT NULL,
  history_initialized INTEGER NOT NULL DEFAULT 0,
  linked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rank_state (
  puuid TEXT NOT NULL REFERENCES linked_users(puuid) ON DELETE CASCADE ON UPDATE CASCADE,
  queue_type TEXT NOT NULL,
  tier TEXT,
  division TEXT,
  league_points INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (puuid, queue_type)
);

CREATE TABLE IF NOT EXISTS match_reports (
  match_id TEXT NOT NULL,
  puuid TEXT NOT NULL,
  discord_id TEXT NOT NULL,
  queue_id INTEGER,
  champion_id INTEGER,
  win INTEGER,
  played_at BIGINT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'ignored', 'baseline')),
  payload_json TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (match_id, puuid)
);

CREATE INDEX IF NOT EXISTS idx_match_reports_pending
  ON match_reports (puuid, status, played_at);

CREATE TABLE IF NOT EXISTS api_cache (
  cache_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_cache_expires ON api_cache (expires_at);
`;

const LINKED_USER_INSERT_SQL = `
  INSERT INTO linked_users
    (discord_id, puuid, game_name, tag_line, history_initialized, linked_at)
  VALUES ($1, $2, $3, $4, $5, $6)
`;

const RANK_UPSERT_SQL = `
  INSERT INTO rank_state
    (puuid, queue_type, tier, division, league_points, wins, losses, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  ON CONFLICT (puuid, queue_type) DO UPDATE SET
    tier = EXCLUDED.tier,
    division = EXCLUDED.division,
    league_points = EXCLUDED.league_points,
    wins = EXCLUDED.wins,
    losses = EXCLUDED.losses,
    updated_at = EXCLUDED.updated_at
`;

const MATCH_INSERT_SQL = `
  INSERT INTO match_reports
    (match_id, puuid, discord_id, queue_id, champion_id, win, played_at, status, payload_json, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  ON CONFLICT (match_id, puuid) DO NOTHING
`;

interface LinkedUserRecord {
  discord_id: string;
  puuid: string;
  game_name: string;
  tag_line: string;
  history_initialized: number;
  linked_at: string;
}

interface RankStateRecord {
  puuid: string;
  queue_type: string;
  tier: string | null;
  division: string | null;
  league_points: number;
  wins: number;
  losses: number;
  updated_at: string;
}

interface MatchReportRecord {
  match_id: string;
  puuid: string;
  discord_id: string;
  queue_id: number | null;
  champion_id: number | null;
  win: number | null;
  played_at: number | null;
  status: MatchReportStatus;
  payload_json: string | null;
  created_at: string;
  sent_at: string | null;
  attempts: number;
  last_error: string | null;
}

interface CacheEntryRecord {
  value_json: string;
  expires_at: number;
}

export interface NewMatchReport {
  matchId: string;
  puuid: string;
  discordId: string;
  queueId?: number | null;
  championId?: number | null;
  win?: boolean | null;
  playedAt?: number | null;
  status: MatchReportStatus;
  payloadJson?: string | null;
}

export interface CacheEntry {
  valueJson: string;
  expiresAt: number;
}

function rankParams(rank: RankSnapshot, now: string): unknown[] {
  return [
    rank.puuid,
    rank.queueType,
    rank.tier,
    rank.division,
    rank.leaguePoints,
    rank.wins,
    rank.losses,
    now,
  ];
}

function matchReportParams(report: NewMatchReport, now: string): unknown[] {
  return [
    report.matchId,
    report.puuid,
    report.discordId,
    report.queueId ?? null,
    report.championId ?? null,
    report.win === null || report.win === undefined ? null : report.win ? 1 : 0,
    report.playedAt ?? null,
    report.status,
    report.payloadJson ?? null,
    now,
  ];
}

/**
 * Capa de persistencia sobre PostgreSQL (Neon DB). Mismas tablas, columnas y
 * lógica que la versión SQLite anterior, pero con consultas asíncronas y
 * parámetros posicionales ($1, $2, …).
 */
export class BotDatabase {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
    });
  }

  /** Crea el esquema si no existe. Debe ejecutarse antes de arrancar el bot. */
  async init(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async selectRows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.pool.query(sql, params);
    return result.rows as T[];
  }

  // ── Usuarios vinculados ──────────────────────────────────────────────────

  async listLinkedUsers(): Promise<LinkedUser[]> {
    const rows = await this.selectRows<LinkedUserRecord>(
      'SELECT * FROM linked_users ORDER BY linked_at ASC, discord_id ASC',
    );
    return rows.map((row) => this.mapLinkedUser(row));
  }

  async getLinkedUserByDiscordId(discordId: string): Promise<LinkedUser | null> {
    const rows = await this.selectRows<LinkedUserRecord>(
      'SELECT * FROM linked_users WHERE discord_id = $1',
      [discordId],
    );
    return rows[0] ? this.mapLinkedUser(rows[0]) : null;
  }

  async getLinkedUserByPuuid(puuid: string): Promise<LinkedUser | null> {
    const rows = await this.selectRows<LinkedUserRecord>(
      'SELECT * FROM linked_users WHERE puuid = $1',
      [puuid],
    );
    return rows[0] ? this.mapLinkedUser(rows[0]) : null;
  }

  /**
   * Sustituye el vínculo de un miembro por otra cuenta Riot y guarda su rango inicial.
   * Si `historyInitialized` es true, las últimas partidas se marcan como línea base
   * para no notificar partidas antiguas. Se ejecuta en una transacción.
   */
  async replaceLinkedAccount(
    user: Omit<LinkedUser, 'historyInitialized' | 'linkedAt'>,
    ranks: RankSnapshot[],
    baselineMatchIds: string[],
    historyInitialized: boolean,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM match_reports WHERE discord_id = $1', [user.discordId]);
      await client.query('DELETE FROM linked_users WHERE discord_id = $1', [user.discordId]);

      const now = new Date().toISOString();
      await client.query(LINKED_USER_INSERT_SQL, [
        user.discordId,
        user.puuid,
        user.gameName,
        user.tagLine,
        historyInitialized ? 1 : 0,
        now,
      ]);

      for (const rank of ranks) {
        await client.query(RANK_UPSERT_SQL, rankParams(rank, now));
      }
      for (const matchId of baselineMatchIds) {
        await client.query(
          MATCH_INSERT_SQL,
          matchReportParams(
            { matchId, puuid: user.puuid, discordId: user.discordId, status: 'baseline' },
            now,
          ),
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateLinkedUserIdentity(discordId: string, gameName: string, tagLine: string): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET game_name = $1, tag_line = $2 WHERE discord_id = $3',
      [gameName, tagLine, discordId],
    );
  }

  async setHistoryInitialized(puuid: string, initialized: boolean): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET history_initialized = $1 WHERE puuid = $2',
      [initialized ? 1 : 0, puuid],
    );
  }

  /**
   * Elimina el vínculo de un miembro: borra su historial de partidas y su registro
   * en linked_users (rank_state se elimina en cascada por la FK ON DELETE CASCADE).
   * Devuelve el usuario desvinculado, o null si no tenía vínculo.
   */
  async unlinkAccount(discordId: string): Promise<LinkedUser | null> {
    const existing = await this.getLinkedUserByDiscordId(discordId);
    if (!existing) return null;
    await this.pool.query('DELETE FROM match_reports WHERE discord_id = $1', [discordId]);
    await this.pool.query('DELETE FROM linked_users WHERE discord_id = $1', [discordId]);
    return existing;
  }

  // ── Rangos (estado confirmado por el worker) ─────────────────────────────

  async getRankState(puuid: string, queueType: string): Promise<RankSnapshot | null> {
    const rows = await this.selectRows<RankStateRecord>(
      'SELECT * FROM rank_state WHERE puuid = $1 AND queue_type = $2',
      [puuid, queueType],
    );
    return rows[0] ? this.mapRankState(rows[0]) : null;
  }

  async saveRankState(rank: RankSnapshot): Promise<void> {
    await this.pool.query(RANK_UPSERT_SQL, rankParams(rank, new Date().toISOString()));
  }

  // ── Historial de partidas ────────────────────────────────────────────────

  async getMatchReport(matchId: string, puuid: string): Promise<MatchReportRow | null> {
    const rows = await this.selectRows<MatchReportRecord>(
      'SELECT * FROM match_reports WHERE match_id = $1 AND puuid = $2',
      [matchId, puuid],
    );
    return rows[0] ? this.mapMatchReport(rows[0]) : null;
  }

  /** True si ya existe algún reporte para este gameId (dedup del detector global de stacks). */
  async existsMatchReportForGame(matchId: string): Promise<boolean> {
    const rows = await this.selectRows<{ any_report: boolean }>(
      'SELECT COUNT(*) > 0 AS any_report FROM match_reports WHERE match_id = $1',
      [matchId],
    );
    return rows[0]?.any_report === true;
  }

  /** Devuelve true si insertó el registro; false si ya existía. */
  async insertMatchReport(report: NewMatchReport): Promise<boolean> {
    const result = await this.pool.query(
      MATCH_INSERT_SQL,
      matchReportParams(report, new Date().toISOString()),
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listPendingMatchReports(puuid: string): Promise<MatchReportRow[]> {
    const rows = await this.selectRows<MatchReportRecord>(
      `SELECT * FROM match_reports
       WHERE puuid = $1 AND status = 'pending'
       ORDER BY COALESCE(played_at, 0) ASC, created_at ASC, match_id ASC`,
      [puuid],
    );
    return rows.map((row) => this.mapMatchReport(row));
  }

  /**
   * Historial de resultados conocido, del más reciente al más antiguo.
   * Solo incluye partidas con resultado y fecha (rachas y detección de cambios).
   */
  async listMatchHistory(puuid: string, limit = 20): Promise<MatchReportRow[]> {
    const rows = await this.selectRows<MatchReportRecord>(
      `SELECT * FROM match_reports
       WHERE puuid = $1 AND win IS NOT NULL AND played_at IS NOT NULL
       ORDER BY played_at DESC, created_at DESC
       LIMIT $2`,
      [puuid, limit],
    );
    return rows.map((row) => this.mapMatchReport(row));
  }

  /** Completa las estadísticas de una partida de línea base ya registrada. */
  async updateMatchReportStats(
    matchId: string,
    puuid: string,
    stats: {
      queueId: number;
      championId: number;
      win: boolean;
      playedAt: number;
      payloadJson: string | null;
    },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE match_reports
       SET queue_id = $1, champion_id = $2, win = $3, played_at = $4, payload_json = COALESCE($5, payload_json)
       WHERE match_id = $6 AND puuid = $7`,
      [
        stats.queueId,
        stats.championId,
        stats.win ? 1 : 0,
        stats.playedAt,
        stats.payloadJson,
        matchId,
        puuid,
      ],
    );
  }

  /** Marca una partida como no notificable (por ejemplo, remake o cola no clasificatoria). */
  async markMatchReportIgnored(matchId: string, puuid: string, discordId: string): Promise<void> {
    await this.pool.query(
      MATCH_INSERT_SQL,
      matchReportParams(
        { matchId, puuid, discordId, status: 'ignored' },
        new Date().toISOString(),
      ),
    );
  }

  async markMatchReportSent(matchId: string, puuid: string): Promise<void> {
    await this.pool.query(
      `UPDATE match_reports
       SET status = 'sent', sent_at = $1, last_error = NULL
       WHERE match_id = $2 AND puuid = $3 AND status = 'pending'`,
      [new Date().toISOString(), matchId, puuid],
    );
  }

  async markMatchReportFailed(matchId: string, puuid: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE match_reports
       SET attempts = attempts + 1, last_error = $1
       WHERE match_id = $2 AND puuid = $3 AND status = 'pending'`,
      [error.slice(0, 500), matchId, puuid],
    );
  }

  // ── Caché persistente ────────────────────────────────────────────────────

  async getCacheEntry(key: string): Promise<CacheEntry | null> {
    const rows = await this.selectRows<CacheEntryRecord>(
      'SELECT value_json, expires_at FROM api_cache WHERE cache_key = $1',
      [key],
    );
    return rows[0] ? { valueJson: rows[0].value_json, expiresAt: rows[0].expires_at } : null;
  }

  async setCacheEntry(key: string, valueJson: string, expiresAt: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO api_cache (cache_key, value_json, expires_at, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (cache_key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         expires_at = EXCLUDED.expires_at,
         updated_at = EXCLUDED.updated_at`,
      [key, valueJson, expiresAt, new Date().toISOString()],
    );
  }

  async deleteCacheEntry(key: string): Promise<void> {
    await this.pool.query('DELETE FROM api_cache WHERE cache_key = $1', [key]);
  }

  async deleteExpiredCache(nowMs: number = Date.now()): Promise<number> {
    const result = await this.pool.query('DELETE FROM api_cache WHERE expires_at <= $1', [nowMs]);
    return result.rowCount ?? 0;
  }

  // ── Mappers ──────────────────────────────────────────────────────────────

  private mapLinkedUser(row: LinkedUserRecord): LinkedUser {
    return {
      discordId: row.discord_id,
      puuid: row.puuid,
      gameName: row.game_name,
      tagLine: row.tag_line,
      historyInitialized: row.history_initialized === 1,
      linkedAt: row.linked_at,
    };
  }

  private mapRankState(row: RankStateRecord): RankSnapshot {
    return {
      puuid: row.puuid,
      queueType: row.queue_type as RankSnapshot['queueType'],
      tier: row.tier,
      division: row.division,
      leaguePoints: row.league_points,
      wins: row.wins,
      losses: row.losses,
    };
  }

  private mapMatchReport(row: MatchReportRecord): MatchReportRow {
    return {
      matchId: row.match_id,
      puuid: row.puuid,
      discordId: row.discord_id,
      queueId: row.queue_id,
      championId: row.champion_id,
      win: row.win === null ? null : row.win === 1,
      playedAt: row.played_at,
      status: row.status,
      payloadJson: row.payload_json,
      createdAt: row.created_at,
      sentAt: row.sent_at,
      attempts: row.attempts,
      lastError: row.last_error,
    };
  }
}