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
    const linkedByPuuid = new Map(linkedUsers.map((vinculado) => [vinculado.puuid, vinculado]));
    const soloQueueType = RANKED_QUEUES[0].type;

    const rankResults = await Promise.allSettled(
      game.participants.map((participant) =>
        this.riot.getRankSet(participant.puuid),
      ),
    );

    const soloRanks: Record<string, RankSnapshot | null> = {};
    const displayNames: Record<string, string> = {};

    game.participants.forEach((participant, index) => {
      const vinculado = linkedByPuuid.get(participant.puuid);
      displayNames[participant.puuid] =
        vinculado !== undefined
          ? `${vinculado.gameName}#${vinculado.tagLine}`
          : (participant.riotId ?? participant.summonerName ?? 'Invocador oculto');

      const resultado = rankResults[index];
      if (resultado?.status === 'fulfilled') {
        soloRanks[participant.puuid] =
          resultado.value.solo.queueType === soloQueueType ? resultado.value.solo : null;
      } else {
        soloRanks[participant.puuid] = null;
        logger.warn('No se pudo consultar el rango de un participante de la partida activa', {
          puuid: participant.puuid,
          error: resultado?.status === 'rejected' ? resultado.reason : 'resultado ausente',
        });
      }
    });

    return { user, game, soloRanks, displayNames };
  }
}
