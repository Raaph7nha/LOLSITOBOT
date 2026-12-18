import type { LinkedUser, RankSet } from '../types/app.js';
import type { ActiveGame, ChampionMastery, SummonerInfo } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import type { RiotService } from './riot/riotService.js';

export interface ProfileData {
  user: LinkedUser;
  summoner: SummonerInfo;
  ranks: RankSet;
  masteries: ChampionMastery[] | null;
  activeGame: ActiveGame | null;
  liveStatusUnavailable: boolean;
}

export class ProfileService {
  constructor(private readonly riot: RiotService) {}

  async getProfile(user: LinkedUser): Promise<ProfileData> {
    const [summoner, ranks] = await Promise.all([
      this.riot.getSummonerByPuuid(user.puuid),
      this.riot.getRankSet(user.puuid),
    ]);

    const [masteriesResult, activeGameResult] = await Promise.allSettled([
      this.riot.getTopMasteries(user.puuid, 3),
      this.riot.getActiveGame(user.puuid),
    ]);

    if (masteriesResult.status === 'rejected') {
      logger.warn('No se pudo consultar la maestría para el perfil', {
        discordId: user.discordId,
        error: masteriesResult.reason,
      });
    }
    if (activeGameResult.status === 'rejected') {
      logger.warn('No se pudo consultar la partida activa para el perfil', {
        discordId: user.discordId,
        error: activeGameResult.reason,
      });
    }

    return {
      user,
      summoner,
      ranks,
      masteries: masteriesResult.status === 'fulfilled' ? masteriesResult.value : null,
      activeGame: activeGameResult.status === 'fulfilled' ? activeGameResult.value : null,
      liveStatusUnavailable: activeGameResult.status === 'rejected',
    };
  }
}
