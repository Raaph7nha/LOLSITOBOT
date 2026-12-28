import type { RankSet, LinkedUser } from '../types/app.js';
import type { RiotAccount, SummonerInfo } from '../types/riot.js';
import type { BotDatabase } from '../db/database.js';
import {
  AppError,
  AccountAlreadyLinkedError,
  NotLinkedError,
  NoPrimaryLinkError,
  RiotAccountNotFoundError,
  ValorantAccountNotFoundError,
} from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { parseRiotId } from '../utils/text.js';
import { RiotApiError } from './riot/riotApiError.js';
import type { RiotService } from './riot/riotService.js';
import type { ValorantService } from './valorant/valorantService.js';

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
    /** Servicio de Valorant (validación de la cuenta secundaria); opcional. */
    private readonly valorant: ValorantService | null = null,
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
   * Vincula (o actualiza) la cuenta SECUNDARIA de VALORANT de un miembro sin
   * tocar su cuenta principal de LoL:
   *
   * 1. Valida el formato `Nombre#TAG` (`parseRiotId` → `InvalidRiotIdError`).
   * 2. Exige un vínculo principal existente (`NoPrimaryLinkError` si falta).
   * 3. Best-effort contra la API de Valorant (Account-V1 regional, la misma
   *    fuente que usa el poller — "HenrikDev" en los comentarios del worker):
   *    404 → `ValorantAccountNotFoundError`; API caída → WARN y se guarda sin
   *    PUUID (la validación de existencia se reintenta en el próximo ciclo).
   * 4. Deduplicación por PUUID: si la cuenta secundaria ya pertenece a otro
   *    miembro → `AccountAlreadyLinkedError`.
   *
   * Compatibilidad total: si el usuario juega con la MISMA cuenta en LoL y
   * VALORANT, basta con guardarla como secundaria (el PUID coincide con el
   * principal) o simplemente no guardar nada (fallback `game_name#tag_line`).
   */
  async linkValorantSecondary(discordId: string, rawRiotId: string): Promise<LinkedUser> {
    const { gameName, tagLine } = parseRiotId(rawRiotId);

    const existing = await this.database.getLinkedUserByDiscordId(discordId);
    if (!existing) throw new NoPrimaryLinkError();

    let valorantPuuid: string | null = null;
    let resolvedGameName = gameName;
    let resolvedTagLine = tagLine;

    if (this.valorant) {
      try {
        const account = await this.valorant.getAccountByRiotId(gameName, tagLine);
        if (!account) throw new ValorantAccountNotFoundError();
        valorantPuuid = account.puuid;
        resolvedGameName = account.gameName;
        resolvedTagLine = account.tagLine;

        // Deduplicación: la misma cuenta de Valorant no puede ser secundaria
        // de dos miembros distintos a la vez.
        const owner = await this.database.getLinkedUserByValorantPuuid(account.puuid);
        if (owner && owner.discordId !== discordId) {
          throw new AccountAlreadyLinkedError(owner);
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        // Best-effort: la API de Valorant no está disponible; se guarda la
        // cuenta secundaria sin PUUID (deduplicación se resolverá luego).
        logger.warn(
          'No se pudo validar la cuenta secundaria de VALORANT contra la API; se guarda sin PUUID',
          { discordId, error },
        );
      }
    }

    const valorantRiotId = `${resolvedGameName}#${resolvedTagLine}`;
    await this.database.setValorantSecondaryAccount(discordId, valorantRiotId, valorantPuuid);

    const user = await this.database.getLinkedUserByDiscordId(discordId);
    if (!user) throw new Error('El vínculo existente desapareció durante la actualización.');
    return user;
  }

  /**
   * Quita SOLO la cuenta secundaria de VALORANT (la cuenta principal de LoL,
   * su historial y sus rangos quedan intactos; el rol de verificado tampoco
   * se retira). Devuelve el usuario tal como estaba antes del borrado, o null
   * si no tiene vínculo principal.
   */
  async unlinkValorantSecondary(discordId: string): Promise<LinkedUser | null> {
    const existing = await this.database.getLinkedUserByDiscordId(discordId);
    if (!existing) return null;
    await this.database.clearValorantSecondaryAccount(discordId);
    return existing;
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
