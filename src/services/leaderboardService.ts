import { RANKED_QUEUES } from '../config/constants.js';
import type { BotDatabase } from '../db/database.js';
import type { LinkedUser } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import { rankSortScore } from '../utils/rank.js';
import type { RiotService } from './riot/riotService.js';

export interface LeaderboardEntry {
  user: LinkedUser;
  solo: RankSnapshot;
  /** true si Riot falló y se muestran los datos guardados por el worker. */
  stale: boolean;
}

function unrankedSnapshot(puuid: string): RankSnapshot {
  return {
    puuid,
    queueType: RANKED_QUEUES[0].type,
    tier: null,
    division: null,
    leaguePoints: 0,
    wins: 0,
    losses: 0,
  };
}

export function compareLeaderboardEntries(a: LeaderboardEntry, b: LeaderboardEntry): number {
  const scoreA = rankSortScore(a.solo);
  const scoreB = rankSortScore(b.solo);
  if (scoreA !== scoreB) return scoreB - scoreA;
  return a.user.gameName.localeCompare(b.user.gameName, 'es');
}

export class LeaderboardService {
  constructor(
    private readonly database: BotDatabase,
    private readonly riot: RiotService,
  ) {}

  async getEntries(): Promise<LeaderboardEntry[]> {
    const users = await this.database.listLinkedUsers();
    const resultados = await Promise.allSettled(
      users.map((user) => this.riot.getRankSet(user.puuid)),
    );

    const entradas = await Promise.all(
      users.map(async (user, index) => {
        const resultado = resultados[index];
        if (resultado?.status === 'fulfilled') {
          return { user, solo: resultado.value.solo, stale: false };
        }

        const saved = await this.database.getRankState(user.puuid, RANKED_QUEUES[0].type);
        logger.warn('No se pudo actualizar el rango para el leaderboard; se usan datos guardados', {
          discordId: user.discordId,
          error: resultado?.status === 'rejected' ? resultado.reason : 'resultado ausente',
        });
        return { user, solo: saved ?? unrankedSnapshot(user.puuid), stale: true };
      }),
    );

    return entradas.sort(compareLeaderboardEntries);
  }
}
