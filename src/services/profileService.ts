import type { BotDatabase } from '../db/database.js';
import type { LinkedAccount, LinkedUser, RankSet } from '../types/app.js';
import type { ActiveGame, ChampionMastery, SummonerInfo } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import type { RiotService } from './riot/riotService.js';
import { getValorantAgentDisplayIcon } from './valorant/valorantAgentCatalog.js';
import { isUuidV4OrStandard } from './valorant/valorantClient.js';
import type { ValorantRankInfo, ValorantService } from './valorant/valorantService.js';

export interface ProfileData {
  user: LinkedUser;
  summoner: SummonerInfo;
  ranks: RankSet;
  masteries: ChampionMastery[] | null;
  activeGame: ActiveGame | null;
  liveStatusUnavailable: boolean;
}

/** Partida mínima para el conteo de agentes más jugados (caché local o API). */
export interface PartidaAgente {
  matchId: string;
  agent: string;
}

/**
 * Top N agentes más jugados a partir de partidas (caché local
 * `valorant_match_reports` y/o historial reciente de HenrikDev `v3/matches`).
 * DEDUPLICACIÓN por `matchId`: al mezclar fuentes, una partida nunca se cuenta
 * dos veces. Ignora agentes vacíos/`Desconocido` y ordena por cantidad de
 * partidas (empates: alfabético en español, estable). Función pura: la
 * consumen el perfil multi-juego y las pruebas.
 */
export function topAgentesPorPartidas(
  partidas: readonly PartidaAgente[],
  limite = 3,
): { agent: string; partidas: number }[] {
  const conteos = new Map<string, number>();
  const vistos = new Set<string>();
  for (const partida of partidas) {
    if (vistos.has(partida.matchId)) continue;
    vistos.add(partida.matchId);
    const agente = partida.agent?.trim();
    if (!agente || agente.toLowerCase() === 'desconocido') continue;
    conteos.set(agente, (conteos.get(agente) ?? 0) + 1);
  }
  return [...conteos.entries()]
    .map(([agent, cantidad]) => ({ agent, partidas: cantidad }))
    .sort(
      (a, b) => b.partidas - a.partidas || a.agent.localeCompare(b.agent, 'es'),
    )
    .slice(0, limite);
}

/** Agente del bloque VALORANT del perfil con su retrato oficial. */
export interface AgentePerfil {
  /** Nombre del agente tal cual lo devuelve HenrikDev (p. ej. `Breach`). */
  nombre: string;
  /** Partidas jugadas con ese agente (caché local + API reciente). */
  partidas: number;
  /** Retrato oficial `displayIcon` (valorant-api.com); null si no disponible. */
  iconoUrl: string | null;
}

/** Bloque League of Legends del perfil (null = sin cuenta LoL vinculada). */
export interface BloqueLolPerfil {
  riotId: string;
  /** Invocador; null si Summoner-V4 falló (el bloque degrada con mensaje). */
  summoner: SummonerInfo | null;
  /** Rangos Solo/Dúo + Flex; null si League-V4 falló. */
  ranks: RankSet | null;
  /** Top 3 maestrías (`champion-mastery-v4`); null si el endpoint falló. */
  masteries: ChampionMastery[] | null;
}

/**
 * Bloque LoL Secundaria del perfil (null = sin cuenta secundaria vinculada):
 * solo se muestra el rango (el Top 3 de campeones y el rol automático siguen
 * siendo exclusivamente de la cuenta Principal).
 */
export interface BloqueLolSecundariaPerfil {
  riotId: string;
  /** Rangos Solo/Dúo + Flex; null si League-V4 falló (degrada con mensaje). */
  ranks: RankSet | null;
}

/** Bloque VALORANT del perfil (null = sin cuenta VALORANT vinculada). */
export interface BloqueValorantPerfil {
  riotId: string;
  /** MMR actual (HenrikDev, por PUUID cuando existe); null sin rango/fallo. */
  rank: ValorantRankInfo | null;
  /** Top 3 agentes más jugados con retrato oficial (valorant-api.com). */
  topAgentes: AgentePerfil[];
  /** true si ni la caché local ni HenrikDev pudieron dar datos de agentes. */
  agentesNoDisponibles: boolean;
}

/** Perfil multi-juego de `/perfil`: se adapta a los juegos vinculados. */
export interface GameProfileData {
  account: LinkedAccount;
  /** null = el miembro no tiene cuenta de LoL vinculada. */
  lol: BloqueLolPerfil | null;
  /** null = el miembro no tiene cuenta LoL Secundaria vinculada. */
  lolSecundaria: BloqueLolSecundariaPerfil | null;
  /** null = el miembro no tiene cuenta de VALORANT vinculada. */
  valorant: BloqueValorantPerfil | null;
}

export class ProfileService {
  constructor(
    private readonly riot: RiotService,
    private readonly database: BotDatabase,
    private readonly valorant: ValorantService,
  ) {}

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

  /**
   * Perfil MULTI-JUEGO para `/perfil`: adapta el embed a los juegos vinculados
   * del miembro — League of Legends (rango Solo/Dúo + Flex, winrate y top 3
   * campeones con Data Dragon) y/o VALORANT (MMR actual y top 3 agentes con
   * retratos de valorant-api.com), de forma TOTALMENTE INDEPENDIENTE: cada
   * bloque se consulta solo si su juego está vinculado.
   *
   * RESILIENCIA: todos los bloques son best-effort — un fallo parcial (Riot o
   * HenrikDev caído, caché vacía) se loguea en WARN y el bloque degrada con un
   * mensaje claro; nunca rompe el comando ni el otro juego.
   */
  async getGameProfile(account: LinkedAccount): Promise<GameProfileData> {
    const tieneLol =
      account.puuid !== null && account.gameName !== null && account.tagLine !== null;
    // Cuenta LoL Secundaria: slot independiente (`lol_secondary_*`); solo se
    // muestra su rango (los roles y el Top 3 son de la cuenta Principal).
    const tieneLolSecundaria =
      account.lolSecondaryPuuid !== null &&
      account.lolSecondaryGameName !== null &&
      account.lolSecondaryTagLine !== null;
    // VALORANT "vinculado" = opt-in del poller (`valorant_enabled`, marcado por
    // `/vincular` con `juego: valorant` o `juego: ambos`) o cuenta propia.
    const tieneValorant = account.valorantEnabled === true || account.valorantRiotId !== null;

    const [lol, lolSecundaria, valorant] = await Promise.all([
      tieneLol ? this.buildLolBlock(account) : Promise.resolve(null),
      tieneLolSecundaria ? this.buildLolSecundariaBlock(account) : Promise.resolve(null),
      tieneValorant ? this.buildValorantBlock(account) : Promise.resolve(null),
    ]);

    return { account, lol, lolSecundaria, valorant };
  }

  /** Bloque LoL: invocador + rangos + top 3 maestrías (todo best-effort). */
  private async buildLolBlock(account: LinkedAccount): Promise<BloqueLolPerfil> {
    const puuid = account.puuid as string;
    const riotId = `${account.gameName}#${account.tagLine}`;
    const [summonerResult, ranksResult, masteriesResult] = await Promise.allSettled([
      this.riot.getSummonerByPuuid(puuid),
      this.riot.getRankSet(puuid),
      this.riot.getTopMasteries(puuid, 3),
    ]);

    if (summonerResult.status === 'rejected') {
      logger.warn('No se pudo consultar el invocador para el perfil multi-juego', {
        discordId: account.discordId,
        error: summonerResult.reason,
      });
    }
    if (ranksResult.status === 'rejected') {
      logger.warn('No se pudo consultar el rango para el perfil multi-juego', {
        discordId: account.discordId,
        error: ranksResult.reason,
      });
    }
    if (masteriesResult.status === 'rejected') {
      logger.warn('No se pudo consultar la maestría para el perfil multi-juego', {
        discordId: account.discordId,
        error: masteriesResult.reason,
      });
    }

    return {
      riotId,
      summoner: summonerResult.status === 'fulfilled' ? summonerResult.value : null,
      ranks: ranksResult.status === 'fulfilled' ? ranksResult.value : null,
      masteries: masteriesResult.status === 'fulfilled' ? masteriesResult.value : null,
    };
  }

  /**
   * Bloque LoL Secundaria: solo el rango Solo/Dúo + Flex de la cuenta
   * secundaria (`lol_secondary_puuid`). Best-effort: si League-V4 falla, el
   * bloque degrada con un mensaje claro sin romper el resto del perfil.
   */
  private async buildLolSecundariaBlock(
    account: LinkedAccount,
  ): Promise<BloqueLolSecundariaPerfil> {
    const puuid = account.lolSecondaryPuuid as string;
    const riotId = `${account.lolSecondaryGameName}#${account.lolSecondaryTagLine}`;
    const ranks = await this.riot.getRankSet(puuid).catch((error: unknown) => {
      logger.warn('No se pudo consultar el rango de la cuenta LoL secundaria para el perfil', {
        discordId: account.discordId,
        error,
      });
      return null;
    });
    return { riotId, ranks };
  }

  /**
   * Bloque VALORANT: MMR actual (se prefiere el endpoint por PUID, que
   * sobrevive a cambios de nick; fallback a name+TAG) + top 3 agentes más
   * jugados (caché local `valorant_match_reports` y, si trae pocas partidas,
   * el historial reciente de HenrikDev `v3/matches`; deduplicación por
   * `matchId` al mezclar fuentes). Los retratos salen de valorant-api.com
   * (`getValorantAgentDisplayIcon`, caché 24 h en memoria).
   */
  private async buildValorantBlock(account: LinkedAccount): Promise<BloqueValorantPerfil> {
    const identidad = this.resolveValorantIdentity(account);
    if (!identidad) {
      return { riotId: '', rank: null, topAgentes: [], agentesNoDisponibles: true };
    }

    const [rank, topAgentes] = await Promise.all([
      this.getValorantRank(account),
      this.getValorantTopAgentes(account, 3),
    ]);

    return {
      riotId: identidad.riotId,
      rank,
      topAgentes,
      agentesNoDisponibles: topAgentes.length === 0,
    };
  }

  /**
   * Identidad vigente de VALORANT de una cuenta: `valorant_riot_id` (cuenta
   * propia) con fallback a la cuenta principal (`juego: ambos`, Riot ID
   * universal) + PUID efectivo (el de VALORANT cuando existe, si no el de la
   * cuenta principal). null si no hay ninguna identidad utilizable.
   */
  private resolveValorantIdentity(account: LinkedAccount): {
    riotId: string;
    gameName: string;
    tagLine: string;
    puuid: string | null;
  } | null {
    const riotId =
      account.valorantRiotId ??
      (account.gameName && account.tagLine ? `${account.gameName}#${account.tagLine}` : null);
    if (!riotId) return null;
    const separator = riotId.lastIndexOf('#');
    return {
      riotId,
      gameName: separator > 0 ? riotId.slice(0, separator) : riotId,
      tagLine: separator > 0 ? riotId.slice(separator + 1) : '',
      puuid: account.valorantPuuid ?? account.puuid,
    };
  }

  /**
   * MMR actual de VALORANT de una cuenta (misma lógica que el bloque
   * VALORANT de `/perfil`): se prefiere el endpoint por PUID (sobrevive a
   * cambios de nick), con fallback a name+TAG. Persiste el rango en
   * `valorant_rank_state` (best effort). NUNCA lanza: devuelve null sin
   * rango o ante cualquier fallo de la API (el worker de roles lo reintenta
   * en el siguiente ciclo).
   */
  async getValorantRank(account: LinkedAccount): Promise<ValorantRankInfo | null> {
    const identidad = this.resolveValorantIdentity(account);
    if (!identidad) return null;
    const { gameName, tagLine } = identidad;
    // Un PUID que no es un UUID estándar (p. ej. heredado de LoL por un
    // backfill) jamás se consulta por `by-puuid` (HenrikDev respondería 400
    // `Invalid UUID/PUUID` code 43 en cada consulta): se usa directamente el
    // fallback por name+TAG.
    const puuidValido = isUuidV4OrStandard(identidad.puuid) ? identidad.puuid : null;
    const rank = puuidValido
      ? await this.valorant.getPlayerRankByPuuid(puuidValido)
      : await this.valorant.getPlayerRank(gameName, tagLine);
    if (puuidValido && rank) {
      await this.database
        .saveValorantRankState({ puuid: puuidValido, tier: rank.tier, rankTier: rank.rankTier })
        .catch((error: unknown) =>
          logger.debug('No se pudo guardar el rango de VALORANT en la caché local', {
            discordId: account.discordId,
            error,
          }),
        );
    }
    return rank;
  }

  /**
   * Top N agentes más jugados de una cuenta (misma lógica que el bloque
   * VALORANT de `/perfil`): caché local `valorant_match_reports` primero
   * (consulta gratis a Neon) y, si trae menos de 3 partidas, el historial
   * reciente de HenrikDev `v3/matches`; deduplicación por `matchId` al
   * mezclar fuentes. Con retratos de valorant-api.com (`getValorantTopAgentes`
   * los usa `/perfil`; el worker de roles solo necesita el nombre). NUNCA
   * lanza: ante fallos devuelve lo disponible (posiblemente `[]`).
   */
  async getValorantTopAgentes(
    account: LinkedAccount,
    limite = 3,
    conIconos = true,
  ): Promise<AgentePerfil[]> {
    const identidad = this.resolveValorantIdentity(account);
    if (!identidad) return [];
    const { gameName, tagLine, puuid } = identidad;

    const partidasLocales = puuid
      ? await this.database
          .listValorantMatchHistory(puuid, 50)
          .catch((error: unknown) => {
            logger.debug('No se pudo leer la caché local de partidas de VALORANT', {
              discordId: account.discordId,
              error,
            });
            return [];
          })
      : [];
    let partidas: PartidaAgente[] = partidasLocales.map((fila) => ({
      matchId: fila.matchId,
      agent: fila.agent,
    }));
    if (partidas.length < 3) {
      try {
        const historial = await this.valorant.getMatchHistory(gameName, tagLine, 10, puuid, true);
        partidas = [
          ...partidas,
          ...historial.map((partida) => ({
            matchId: partida.matchId,
            agent: partida.player.agent,
          })),
        ];
      } catch (error) {
        logger.warn('No se pudo consultar el historial de HenrikDev para los agentes del perfil', {
          discordId: account.discordId,
          error,
        });
      }
    }

    const top = topAgentesPorPartidas(partidas, limite);
    return Promise.all(
      top.map(async ({ agent, partidas: cantidad }) => ({
        nombre: agent,
        partidas: cantidad,
        iconoUrl: conIconos ? await getValorantAgentDisplayIcon(agent) : null,
      })),
    );
  }
}
