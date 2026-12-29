import { CACHE_TTL, RANKED_QUEUES } from '../../config/constants.js';
import type { RankSet } from '../../types/app.js';
import type {
  ActiveGame,
  ChampionMastery,
  LeagueEntry,
  MatchDetails,
  RankSnapshot,
  RankedQueueType,
  RiotAccount,
  SummonerInfo,
} from '../../types/riot.js';
import type { CacheService } from '../cacheService.js';
import { RiotApiError } from './riotApiError.js';
import type { RiotClient } from './riotClient.js';

export interface FreshOptions {
  fresh?: boolean;
}

function emptyRank(puuid: string, queueType: RankedQueueType): RankSnapshot {
  return {
    puuid,
    queueType,
    tier: null,
    division: null,
    leaguePoints: 0,
    wins: 0,
    losses: 0,
  };
}

function snapshotFromEntry(
  puuid: string,
  queueType: RankedQueueType,
  entradas: LeagueEntry[],
): RankSnapshot {
  const entrada = entradas.find((candidate) => candidate.queueType === queueType);
  if (!entrada) return emptyRank(puuid, queueType);
  return {
    puuid,
    queueType,
    tier: entrada.tier,
    division: entrada.rank,
    leaguePoints: entrada.leaguePoints,
    wins: entrada.wins,
    losses: entrada.losses,
  };
}

/**
 * Fachada de los endpoints oficiales de Riot con caché (TTL distinto según el dato).
 */
export class RiotService {
  constructor(
    private readonly client: RiotClient,
    private readonly cache: CacheService,
    private readonly platform: string,
    private readonly region: string,
  ) {}

  async getAccountByRiotId(gameName: string, tagLine: string): Promise<RiotAccount> {
    const key = `riot:account:${this.region}:${gameName.toLowerCase()}:${tagLine.toLowerCase()}`;
    return this.cache.getOrSet(key, CACHE_TTL.accountSeconds, () =>
      this.client.requestRegional<RiotAccount>(
        `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`,
      ),
    );
  }

  /**
   * Account-V1 por PUUID (lo usa el scouting para el Riot ID de un invocador y
   * el worker de LoL para sincronizar `game_name#tag_line` tras un cambio de
   * nick: el PUUID es estable, la identidad visible puede cambiar).
   * `fresh: true` fuerza la consulta saltándose la caché (lo usa el worker en
   * cada ciclo para detectar cambios de Riot ID sin demora).
   */
  async getAccountByPuuid(puuid: string, options: FreshOptions = {}): Promise<RiotAccount> {
    const key = `riot:account-puuid:${this.region}:${puuid}`;
    return this.cache.getOrSet(
      key,
      CACHE_TTL.accountSeconds,
      () =>
      this.client.requestRegional<RiotAccount>(
        `/riot/account/v1/accounts/by-puuid/${encodeURIComponent(puuid)}`,
      ),
      { force: options.fresh === true },
    );
  }

  async getSummonerByPuuid(puuid: string, options: FreshOptions = {}): Promise<SummonerInfo> {
    const key = `riot:summoner:${this.platform}:${puuid}`;
    return this.cache.getOrSet(
      key,
      CACHE_TTL.summonerSeconds,
      () =>
        this.client.requestPlatform<SummonerInfo>(
          `/lol/summoner/v4/summoners/by-puuid/${encodeURIComponent(puuid)}`,
        ),
      { force: options.fresh === true },
    );
  }

  async getLeagueEntries(puuid: string, options: FreshOptions = {}): Promise<LeagueEntry[]> {
    const key = `riot:league:${this.platform}:${puuid}`;
    return this.cache.getOrSet(
      key,
      CACHE_TTL.leagueSeconds,
      () =>
        this.client.requestPlatform<LeagueEntry[]>(
          `/lol/league/v4/entries/by-puuid/${encodeURIComponent(puuid)}`,
        ),
      { force: options.fresh === true },
    );
  }

  async getRankSet(puuid: string, options: FreshOptions = {}): Promise<RankSet> {
    const entradas = await this.getLeagueEntries(puuid, options);
    const soloQueue = RANKED_QUEUES[0];
    const flexQueue = RANKED_QUEUES[1];
    return {
      solo: snapshotFromEntry(puuid, soloQueue.type, entradas),
      flex: snapshotFromEntry(puuid, flexQueue.type, entradas),
    };
  }

  async getTopMasteries(puuid: string, count = 3): Promise<ChampionMastery[]> {
    const safeCount = Math.min(10, Math.max(1, Math.trunc(count)));
    const key = `riot:mastery:${this.platform}:${puuid}:${safeCount}`;
    return this.cache.getOrSet(key, CACHE_TTL.masterySeconds, () =>
      this.client.requestPlatform<ChampionMastery[]>(
        `/lol/champion-mastery/v4/champion-masteries/by-puuid/${encodeURIComponent(puuid)}/top?count=${safeCount}`,
      ),
    );
  }

  /** Spectator-V5 devuelve 404 cuando el invocador no está en partida. */
  async getActiveGame(puuid: string): Promise<ActiveGame | null> {
    try {
      return await this.client.requestPlatform<ActiveGame>(
        `/lol/spectator/v5/active-games/by-summoner/${encodeURIComponent(puuid)}`,
      );
    } catch (error) {
      if (error instanceof RiotApiError && error.status === 404) return null;
      throw error;
    }
  }

  async getRankedMatchIds(puuid: string, count: number, options: FreshOptions = {}): Promise<string[]> {
    return this.getMatchIds(puuid, count, 'ranked', options);
  }

  async getRecentMatchIds(puuid: string, count: number, options: FreshOptions = {}): Promise<string[]> {
    return this.getMatchIds(puuid, count, null, options);
  }

  async getMatch(matchId: string): Promise<MatchDetails> {
    const key = `riot:match:${this.region}:${matchId}`;
    return this.cache.getOrSet(key, CACHE_TTL.matchDetailsSeconds, () =>
      this.client.requestRegional<MatchDetails>(
        `/lol/match/v5/matches/${encodeURIComponent(matchId)}`,
      ),
    );
  }

  private async getMatchIds(
    puuid: string,
    count: number,
    type: 'ranked' | null,
    options: FreshOptions,
  ): Promise<string[]> {
    const safeCount = Math.min(100, Math.max(1, Math.trunc(count)));
    const typeSegment = type === null ? 'recent' : type;
    const key = `riot:matchids:${this.region}:${puuid}:${typeSegment}:${safeCount}`;
    const typeQuery = type === null ? '' : `&type=${type}`;
    return this.cache.getOrSet(
      key,
      CACHE_TTL.matchIdsSeconds,
      () =>
        this.client.requestRegional<string[]>(
          `/lol/match/v5/matches/by-puuid/${encodeURIComponent(puuid)}/ids?start=0&count=${safeCount}${typeQuery}`,
        ),
      { force: options.fresh === true },
    );
  }
}
