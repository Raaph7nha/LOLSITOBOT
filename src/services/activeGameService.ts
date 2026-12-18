import { RANKED_QUEUES } from '../config/constants.js';
import type { BotDatabase } from '../db/database.js';
import type { LinkedUser } from '../types/app.js';
import type { ActiveGame, RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import type { RiotService } from './riot/riotService.js';

export interface ActiveGameView {
  user: LinkedUser;
  game: ActiveGame;
  /** Rango Solo/Dúo por PUUID; null si no se pudo consultar. */
  soloRanks: Record<string, RankSnapshot | null>;
  displayNames: Record<string, string>;
}

export class ActiveGameService {
  constructor(
    private readonly database: BotDatabase,
    private readonly riot: RiotService,
  ) {}

  async getView(user: LinkedUser): Promise<ActiveGameView | null> {
    const game = await this.riot.getActiveGame(user.puuid);
    if (!game) return null;

    const linkedUsers = await this.database.listLinkedUsers();
    const linkedByPuuid = new Map(linkedUsers.map((linked) => [linked.puuid, linked]));
    const soloQueueType = RANKED_QUEUES[0].type;

    const rankResults = await Promise.allSettled(
      game.participants.map((participant) =>
        this.riot.getRankSet(participant.puuid),
      ),
    );

    const soloRanks: Record<string, RankSnapshot | null> = {};
    const displayNames: Record<string, string> = {};

    game.participants.forEach((participant, index) => {
      const linked = linkedByPuuid.get(participant.puuid);
      displayNames[participant.puuid] =
        linked !== undefined
          ? `${linked.gameName}#${linked.tagLine}`
          : (participant.riotId ?? participant.summonerName ?? 'Invocador oculto');

      const result = rankResults[index];
      if (result?.status === 'fulfilled') {
        soloRanks[participant.puuid] =
          result.value.solo.queueType === soloQueueType ? result.value.solo : null;
      } else {
        soloRanks[participant.puuid] = null;
        logger.warn('No se pudo consultar el rango de un participante de la partida activa', {
          puuid: participant.puuid,
          error: result?.status === 'rejected' ? result.reason : 'resultado ausente',
        });
      }
    });

    return { user, game, soloRanks, displayNames };
  }
}
