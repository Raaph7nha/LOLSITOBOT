import type { RankSet, LinkedAccount, LinkedUser } from '../types/app.js';
import type { RiotAccount, SummonerInfo } from '../types/riot.js';
import type { BotDatabase } from '../db/database.js';
import {
  AppError,
  AccountAlreadyLinkedError,
  NoLoLSummonerError,
  NotLinkedError,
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

  /**
   * Fila completa de vinculación de un miembro (vista de BD): incluye las
   * filas solo-VALORANT con los campos de LoL a NULL. `findLinkedUser` en
   * cambio devuelve null en esas filas (visión exclusiva de LoL).
   */
  async findLinkedAccount(discordId: string): Promise<LinkedAccount | null> {
    return this.database.getLinkedAccountByDiscordId(discordId);
  }

  async requireLinkedUser(discordId: string): Promise<LinkedUser> {
    const user = await this.findLinkedUser(discordId);
    if (!user) throw new NotLinkedError(discordId);
    return user;
  }

  /**
   * Desvincula TODO el vínculo de un miembro (LoL y/o VALORANT). Devuelve la
   * fila tal como estaba (`LinkedAccount`: campos de LoL NULL en filas solo de
   * VALORANT) o null si no tenía vínculo.
   */
  async unlinkAccount(discordId: string): Promise<LinkedAccount | null> {
    return this.database.unlinkAccount(discordId);
  }

  /**
   * Vincula (o actualiza) la cuenta de VALORANT de un miembro de forma
   * COMPLETAMENTE INDEPENDIENTE de LoL:
   *
   * 1. Valida el formato `Nombre#TAG` (`parseRiotId` → `InvalidRiotIdError`).
   * 2. Best-effort contra Account-V1 regional
   *    (`riot/account/v1/accounts/by-riot-id/{gameName}/{tagLine}`, con
   *    `encodeURIComponent` en ambos segmentos — soporta Unicode como `ツ` y
   *    TAG con espacios; la misma fuente que usa el poller): 404 →
   *    `ValorantAccountNotFoundError` con log interno del estado HTTP exacto
   *    y el endpoint; API caída (429/401/red) → WARN con ese diagnóstico y se
   *    guarda sin PUUID. NUNCA se consulta `lol/summoner/v4` (una cuenta
   *    exclusiva de VALORANT no tiene invocador de LoL y devolvería 404).
   * 3. Deduplicación por PUUID: si la cuenta ya pertenece a otro miembro
   *    (como cuenta de VALORANT o como cuenta principal de LoL) →
   *    `AccountAlreadyLinkedError`.
   * 4. UPSERT por `discord_id` (`upsertValorantOnlyAccount`): si el miembro no
   *    tiene fila, se crea con las columnas de LoL a NULL (vinculado solo a
   *    VALORANT); si ya tiene, solo se actualizan los campos de VALORANT — la
   *    cuenta de LoL nunca se exige ni se toca.
   *
   * NO se exige vínculo LoL previo: nadie necesita tener League of Legends
   * vinculado para poder vincular VALORANT.
   */
  async linkValorantSecondary(
    discordId: string,
    rawRiotId: string,
    linkedByDiscordId: string | null = null,
  ): Promise<LinkedAccount> {
    const { gameName, tagLine } = parseRiotId(rawRiotId);

    let valorantPuuid: string | null = null;
    let resolvedGameName = gameName;
    let resolvedTagLine = tagLine;

    if (this.valorant) {
      try {
        const account = await this.valorant.getAccountByRiotId(gameName, tagLine);
        if (!account) {
          // Diagnóstico interno: Riot confirmó 404 (la cuenta no existe en
          // Account-V1). El servicio ya logueó el estado y el endpoint exactos;
          // el usuario recibe el mensaje efímero amable de
          // `ValorantAccountNotFoundError`.
          logger.warn('Validación de cuenta VALORANT fallida: Riot respondió 404 (cuenta no encontrada)', {
            discordId,
            riotId: rawRiotId,
            endpoint: `riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`,
            status: 404,
          });
          throw new ValorantAccountNotFoundError();
        }
        valorantPuuid = account.puuid;
        resolvedGameName = account.gameName;
        resolvedTagLine = account.tagLine;

        // Deduplicación: la misma cuenta no puede ser la cuenta de VALORANT
        // de otro miembro ni su cuenta principal de LoL.
        const ownerValorant = await this.database.getLinkedUserByValorantPuuid(account.puuid);
        if (ownerValorant && ownerValorant.discordId !== discordId) {
          throw new AccountAlreadyLinkedError(ownerValorant);
        }
        const ownerLol = await this.database.getLinkedUserByPuuid(account.puuid);
        if (ownerLol && ownerLol.discordId !== discordId) {
          throw new AccountAlreadyLinkedError(ownerLol);
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        // Best-effort: la API de Valorant no está disponible (429/401/red); se
        // guarda la cuenta de VALORANT sin PUUID (deduplicación se resolverá
        // luego). El diagnóstico interno incluye estado HTTP exacto y endpoint.
        logger.warn(
          'No se pudo validar la cuenta de VALORANT contra la API; se guarda sin PUUID',
          error instanceof RiotApiError
            ? { discordId, endpoint: error.endpoint, status: error.status, kind: error.kind }
            : { discordId, error },
        );
      }
    }

    const valorantRiotId = `${resolvedGameName}#${resolvedTagLine}`;
    await this.database.upsertValorantOnlyAccount(
      discordId,
      valorantRiotId,
      valorantPuuid,
      linkedByDiscordId,
    );

    const account = await this.database.getLinkedAccountByDiscordId(discordId);
    if (!account) throw new Error('El vínculo de VALORANT no se pudo guardar en la base de datos.');
    return account;
  }

  /**
   * Quita SOLO la cuenta de VALORANT (la cuenta principal de LoL, su historial
   * y sus rangos quedan intactos; el rol de verificado tampoco se retira).
   * Devuelve la fila tal como estaba antes del borrado (`LinkedAccount`), o
   * null si el miembro no tiene ningún vínculo.
   */
  async unlinkValorantSecondary(discordId: string): Promise<LinkedAccount | null> {
    const existing = await this.database.getLinkedAccountByDiscordId(discordId);
    if (!existing) return null;
    if (existing.puuid === null) {
      // Fila solo-VALORANT (sin datos de LoL): no hay nada que conservar, se
      // elimina entera para no dejar una fila fantasma con todo a NULL.
      await this.database.unlinkAccount(discordId);
      return existing;
    }
    await this.database.clearValorantSecondaryAccount(discordId);
    // Sin cuenta de VALORANT ya no hay nada que sondear: opt-in OFF.
    await this.database.setValorantEnabled(discordId, false);
    return existing;
  }

  /**
   * Valida la cuenta con Riot, guarda el rango inicial y marca las últimas partidas
   * como línea base para que el worker no spamee reportes de partidas anteriores.
   *
   * `linkedByDiscordId` registra quién ejecutó la vinculación (el propio
   * miembro o un administrador) para la atribución del DM de confirmación.
   *
   * `options.clearValorantSecondary` (flujo `juego: ambos` de `/vincular`):
   * al vincular la MISMA cuenta como principal para ambos juegos se limpia
   * cualquier `valorant_riot_id`/`valorant_puuid` previo distinto. Sin la
   * opción (flujo `juego: lol`) la cuenta de VALORANT vinculada aparte se
   * conserva intacta.
   */
  async linkAccount(
    discordId: string,
    rawRiotId: string,
    linkedByDiscordId: string | null = null,
    options: { clearValorantSecondary?: boolean } = {},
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

    // Invocador + rangos iniciales. Una cuenta que solo juega VALORANT no
    // tiene invocador de LoL: `lol/summoner/v4/summoners/by-puuid` responde
    // 404 y el mensaje genérico de Riot confundía al usuario ("Riot no
    // encontró esos datos"). Se degrada a un error claro que sugiere vincular
    // la cuenta solo a VALORANT (`juego: valorant`).
    const [summoner, ranks] = await this.fetchSummonerAndRanks(
      account.puuid,
      account.gameName,
      account.tagLine,
    );

    if (sameAccount) {
      await this.database.updateLinkedUserIdentity(
        discordId,
        account.gameName,
        account.tagLine,
        linkedByDiscordId,
      );
      if (options.clearValorantSecondary === true) {
        await this.database.clearValorantSecondaryAccount(discordId);
      }
      for (const rank of [ranks.solo, ranks.flex]) {
        if (!(await this.database.getRankState(account.puuid, rank.queueType))) {
          await this.database.saveRankState(rank);
        }
      }
      // Opt-in estricto del poller de VALORANT (ver `syncValorantOptIn`).
      await this.syncValorantOptIn(discordId, options.clearValorantSecondary === true);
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
      // `juego: lol`: conserva la cuenta de VALORANT ya vinculada; `juego:
      // ambos`: la misma cuenta rige para ambos juegos (se limpia la previa).
      options.clearValorantSecondary !== true,
    );

    // Opt-in estricto del poller de VALORANT (ver `syncValorantOptIn`).
    await this.syncValorantOptIn(discordId, options.clearValorantSecondary === true);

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

  /**
   * Sincroniza el opt-in del poller de VALORANT
   * (`linked_users.valorant_enabled`) tras una vinculación LoL:
   *
   * - `juego: ambos` (`clearValorantSecondary`): TRUE — la misma cuenta rige
   *   para ambos juegos; `valorant_riot_id` queda NULL (se limpia la previa
   *   distinta) y `listValorantAccounts` incluye la cuenta en el siguiente
   *   ciclo vía el fallback `game_name#tag_line` (solo habilitadas).
   * - `juego: lol`: NUNCA se desactiva una cuenta de VALORANT existente. Se
   *   conserva el opt-in si el miembro tiene un `valorant_riot_id` propio
   *   (cuenta de VALORANT aparte vinculada con `juego: valorant`) O ya estaba
   *   habilitado (poller usando su cuenta principal por fallback, caso
   *   `juego: ambos` re-vinculado solo a LoL). Un miembro puramente de LoL
   *   (sin ninguna cuenta de VALORANT) queda con FALSE: no se escanea y no
   *   genera 404 en HenrikDev.
   */
  private async syncValorantOptIn(discordId: string, clearValorantSecondary: boolean): Promise<void> {
    const account = await this.database.getLinkedAccountByDiscordId(discordId);
    if (clearValorantSecondary === true) {
      // `juego: ambos`: la misma cuenta rige para ambos juegos → siempre activo.
      await this.database.setValorantEnabled(discordId, true);
      return;
    }
    // `juego: lol`: solo se conserva el opt-in existente; jamás se apaga una
    // cuenta de VALORANT que ya estaba sondeándose (ni propia ni por fallback).
    const habilitado =
      (account?.valorantRiotId ?? null) !== null || account?.valorantEnabled === true;
    await this.database.setValorantEnabled(discordId, habilitado);
  }

  /**
   * Invocador + rangos de una cuenta de LoL con un error amable cuando la
   * cuenta no tiene invocador de League of Legends (404 en Summoner-V4: caso
   * típico de cuentas exclusivas de VALORANT). El endpoint consultado y el
   * estado HTTP quedan en los logs internos vía `RiotApiError`.
   */
  private async fetchSummonerAndRanks(
    puuid: string,
    gameName: string,
    tagLine: string,
  ): Promise<[SummonerInfo, RankSet]> {
    try {
      return await Promise.all([
        this.riot.getSummonerByPuuid(puuid),
        this.riot.getRankSet(puuid, { fresh: true }),
      ]);
    } catch (error) {
      if (error instanceof RiotApiError && error.status === 404) {
        logger.warn('Vinculación LoL: la cuenta no tiene invocador de League of Legends (404)', {
          endpoint: error.endpoint,
          status: error.status,
          kind: error.kind,
          gameName,
          tagLine,
        });
        throw new NoLoLSummonerError(gameName, tagLine);
      }
      throw error;
    }
  }
}
