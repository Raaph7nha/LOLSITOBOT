import type { RankSet, LinkedUser } from '../types/app.js';
import type { RiotAccount, SummonerInfo } from '../types/riot.js';
import type { BotDatabase } from '../db/database.js';
import {
  AccountAlreadyLinkedError,
  NotLinkedError,
  RiotAccountNotFoundError,
} from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { parseRiotId } from '../utils/text.js';
import { RiotApiError } from './riot/riotApiError.js';
import type { RiotService } from './riot/riotService.js';

export interface LinkResult {
  user: LinkedUser;
  summoner: SummonerInfo;
  ranks: RankSet;
  updatedExisting: boolean;
  historyReady: boolean;
}

export class AccountService {
  constructor(
    private readonly database: BotDatabase,
    private readonly riot: RiotService,
    private readonly matchHistoryCount: number,
  ) {}

  async findLinkedUser(discordId: string): Promise<LinkedUser | null> {
    return this.database.getLinkedUserByDiscordId(discordId);
  }

  async requireLinkedUser(discordId: string): Promise<LinkedUser> {
    const user = await this.findLinkedUser(discordId);
    if (!user) throw new NotLinkedError(discordId);
    return user;
  }

  /** Desvincula la cuenta Riot de un miembro. Devuelve el usuario desvinculado o null. */
  async unlinkAccount(discordId: string): Promise<LinkedUser | null> {
    return this.database.unlinkAccount(discordId);
  }

  /**
   * Valida la cuenta con Riot, guarda el rango inicial y marca las últimas partidas
   * como línea base para que el worker no spamee reportes de partidas anteriores.
   *
   * `linkedByDiscordId` registra quién ejecutó la vinculación (el propio
   * miembro o un administrador) para la atribución del DM de confirmación.
   */
  async linkAccount(
    discordId: string,
    rawRiotId: string,
    linkedByDiscordId: string | null = null,
  ): Promise<LinkResult> {
    const { gameName, tagLine } = parseRiotId(rawRiotId);

    let account: RiotAccount;
    try {
      account = await this.riot.getAccountByRiotId(gameName, tagLine);
    } catch (error) {
      if (error instanceof RiotApiError && error.status === 404) {
        throw new RiotAccountNotFoundError();
      }
      throw error;
    }

    const owner = await this.database.getLinkedUserByPuuid(account.puuid);
    if (owner && owner.discordId !== discordId) throw new AccountAlreadyLinkedError(owner);

    const existingByDiscord = await this.database.getLinkedUserByDiscordId(discordId);
    const sameAccount = existingByDiscord?.puuid === account.puuid;

    const [summoner, ranks] = await Promise.all([
      this.riot.getSummonerByPuuid(account.puuid),
      this.riot.getRankSet(account.puuid, { fresh: true }),
    ]);

    if (sameAccount) {
      await this.database.updateLinkedUserIdentity(
        discordId,
        account.gameName,
        account.tagLine,
        linkedByDiscordId,
      );
      for (const rank of [ranks.solo, ranks.flex]) {
        if (!(await this.database.getRankState(account.puuid, rank.queueType))) {
          await this.database.saveRankState(rank);
        }
      }
      const user = await this.database.getLinkedUserByDiscordId(discordId);
      if (!user) throw new Error('El vínculo existente desapareció durante la actualización.');
      return {
        user,
        summoner,
        ranks,
        updatedExisting: true,
        historyReady: user.historyInitialized,
      };
    }

    let baselineMatchIds: string[] = [];
    let historyReady = false;
    try {
      baselineMatchIds = await this.riot.getRankedMatchIds(account.puuid, this.matchHistoryCount, {
        fresh: true,
      });
      historyReady = true;
    } catch (error) {
      // El vínculo no debe fallar solo porque Match-V5 esté temporalmente caído:
      // el worker marcará el historial existente como línea base en su próximo ciclo.
      logger.warn(
        'No se pudo obtener el historial inicial; el worker lo inicializará en el próximo ciclo',
        { discordId, error },
      );
    }

    await this.database.replaceLinkedAccount(
      {
        discordId,
        puuid: account.puuid,
        gameName: account.gameName,
        tagLine: account.tagLine,
      },
      [ranks.solo, ranks.flex],
      baselineMatchIds,
      historyReady,
      linkedByDiscordId,
    );

    const user = await this.database.getLinkedUserByDiscordId(discordId);
    if (!user) throw new Error('No se pudo guardar el vínculo en la base de datos.');

    return {
      user,
      summoner,
      ranks,
      updatedExisting: existingByDiscord !== null,
      historyReady,
    };
  }
}
