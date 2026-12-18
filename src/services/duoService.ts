import type { LinkedUser } from '../types/app.js';
import { computeDuoStats, type DuoStats } from '../utils/duo.js';
import type { RiotService } from './riot/riotService.js';

export interface DuoResult {
  first: LinkedUser;
  second: LinkedUser;
  stats: DuoStats;
}

export const DUO_MATCH_SAMPLE_SIZE = 20;

export class DuoService {
  constructor(private readonly riot: RiotService) {}

  async getStats(first: LinkedUser, second: LinkedUser): Promise<DuoResult> {
    const [firstMatchIds, secondMatchIds] = await Promise.all([
      this.riot.getRecentMatchIds(first.puuid, DUO_MATCH_SAMPLE_SIZE),
      this.riot.getRecentMatchIds(second.puuid, DUO_MATCH_SAMPLE_SIZE),
    ]);

    const secondSet = new Set(secondMatchIds);
    const sharedMatchIds = [...new Set(firstMatchIds)].filter((matchId) => secondSet.has(matchId));
    const matches = await Promise.all(sharedMatchIds.map((matchId) => this.riot.getMatch(matchId)));
    const stats = computeDuoStats(matches, first.puuid, second.puuid);

    return { first, second, stats };
  }
}
