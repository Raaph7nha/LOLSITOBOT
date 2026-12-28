import { CACHE_TTL } from '../../config/constants.js';
import type { RiotAccount, ValorantMap, ValorantMode } from '../../types/riot.js';
import type { CacheService } from '../cacheService.js';
import { RiotApiError } from '../riot/riotApiError.js';
import { ValorantClient } from './valorantClient.js';
import { logger } from '../../utils/logger.js';

/** Maps de Valorant con sus IDs**. */
const VALORANT_MAPS: Record<number, ValorantMap> = {
  2: 'Ascent',
  3: 'Bind',
  4: 'Haven',
  5: 'Icebox',
  7: 'Split',
  8: 'Shoreline',
  9: 'Breeze',
  10: 'Fracture',
  11: 'Pearl',
  12: 'Portals',
  13: 'Abyss',
  14: 'Lotus',
  15: 'Voyager',
  16: 'Lempicka',
};

/** Modos de partida**. */
const VALORANT_MODES: Record<number, ValorantMode> = {
  0: 'Unrated',
  1: 'Competitive',
  2: 'Deathmatch',
  3: 'Spike Rush',
  4: 'Escalation',
  5: 'Team Deathmatch',
  6: 'TGA',
};

/** Partida de Valorant con datos del jugador**. */
export interface ValorantMatch {
  matchId: string;
  gameMode: ValorantMode;
  map: ValorantMap;
  gameVersion: string;
  gameCreation: number;
  gameDuration: number;
  winningTeam: number;
  player: {
    puuid: string;
    name: string;
    agent: string;
    kills: number;
    deaths: number;
    assists: number;
    acs: number;
    score: number;
    teamId: number;
    won: boolean;
  };
}

/** Respuesta genérica de la API de Valorant**. */
interface ValorantApiResponse {
  [key: string]: unknown;
}

/** Servicio para consultar el historial de partidas de Valorant**.
 *
 * Este servicio usa la API de Riot ( parte de Riot Games) para obtener
 * el historial de partidas de Valorant. Incluye caché y manejo de errores.
 */
export class ValorantService {
  constructor(
    private readonly client: ValorantClient,
    private readonly cache: CacheService,
    private readonly region: string,
  ) {}

  /** Obtiene el historial de partidas de un jugador por PUUID**.
   * @param puuid - El PUUID del jugador.
   * @param count - Número máximo de partidas a obtener.
   * @param fresh - Si true, ignora la caché.
   * @returns Array de partidas con datos del jugador.
   */
  async getMatchHistory(
    puuid: string,
    count: number = 20,
    fresh: boolean = false,
  ): Promise<ValorantMatch[]> {
    const key = `valorant:history:${this.region}:${puuid}:${count}`;

    return this.cache.getOrSet(key, CACHE_TTL.matchIdsSeconds, async () => {
      try {
        // Para Valorant, usamos el endpoint de Riot API para obtener el historial
        // que devuelve partidas de todos los juegos; filtramos por Valorant
        const response = await this.fetchPlayerMatchHistory(puuid, count);
        return this.normalizeMatchHistory(response, puuid);
      } catch (error) {
        logger.error('Error al obtener historial de Valorant', { puuid, error });
        return [];
      }
    }, { force: fresh });
  }

  /**
   * Resuelve un Riot ID (`Nombre#TAG`) a su PUUID universal vía Account-V1
   * (endpoint regional; sirve para cualquier juego de Riot, incluido
   * VALORANT). Cuenta EXCLUSIVA de VALORANT: no se consulta ningún endpoint
   * de invocador de LoL (`lol/summoner/v4`), que respondería 404.
   *
   * Devuelve null si Riot confirma 404 (la cuenta no existe); los errores de
   * red/API se propagan para que el llamador decida el best-effort. Lo usa la
   * vinculación de VALORANT en `/vincular`.
   *
   * `gameName` y `tagLine` se codifican con `encodeURIComponent` (soporta
   * símbolos Unicode como `ツ` y TAG con espacios), y cada fallo se loguea con
   * el estado HTTP exacto (404/429/401…) y el endpoint consultado.
   */
  async getAccountByRiotId(gameName: string, tagLine: string): Promise<RiotAccount | null> {
    const endpoint = `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`;
    const key = `valorant:account:${this.region}:${gameName.toLowerCase()}:${tagLine.toLowerCase()}`;
    return this.cache.getOrSet(key, CACHE_TTL.accountSeconds, async () => {
      try {
        return await this.client.request<RiotAccount>(endpoint);
      } catch (error) {
        if (error instanceof RiotApiError) {
          // Diagnóstico interno: estado HTTP exacto + endpoint consultado
          // (404 = cuenta inexistente → null; 429/401/red → se propaga).
          logger.warn('Riot rechazó la validación de cuenta de VALORANT', {
            endpoint: error.endpoint,
            status: error.status,
            kind: error.kind,
            detail: error.detail,
          });
          if (error.status === 404) return null;
        }
        throw error;
      }
    });
  }

  /** Obtiene los detalles de una partida específica**.
   * @param matchId - El ID de la partida.
   * @param fresh - Si true, ignora la caché.
   * @returns Detalles de la partida.
   */
  async getMatchDetails(matchId: string, fresh: boolean = false): Promise<ValorantMatch | null> {
    const key = `valorant:match:${this.region}:${matchId}`;

    return this.cache.getOrSet(key, CACHE_TTL.matchDetailsSeconds, async () => {
      try {
        const response = await this.client.request<any>(
          `/val/match/v1/matches/${encodeURIComponent(matchId)}`,
        );
        return this.normalizeMatchDetail(response);
      } catch (error) {
        if (error instanceof Error && error.message.includes('404')) {
          logger.warn('Partida no encontrada en Valorant', { matchId });
          return null;
        }
        logger.error('Error al obtener detalles de partida Valorant', { matchId, error });
        return null;
      }
    }, { force: fresh });
  }

  /** Obtiene la cuenta de Valorant por PUUID**.
   * @param puuid - El PUUID del jugador.
   * @returns Información de la cuenta.
   */
  async getPlayerByPuuid(puuid: string): Promise<{ gameName: string; tagLine: string } | null> {
    try {
      const response = await this.client.request<{ accountName: string; tagLine: string }>(
        `/val/account/v1/accounts/by-puuid/${encodeURIComponent(puuid)}`,
      );

      return {
        gameName: response.accountName,
        tagLine: response.tagLine,
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes('404')) {
        return null;
      }
      logger.error('Error al obtener cuenta de Valorant', { puuid, error });
      return null;
    }
  }

  /** Obtiene el ranking de un jugador de Valorant**.
   * @param puuid - El PUUID del jugador.
   * @returns Estado del rango o null si no tiene rango.
   */
  async getPlayerRank(puuid: string): Promise<{ tier: string; rankTier: number } | null> {
    try {
      const response = await this.client.request<{
        'RANKED'?: {
          'Competitive'?: {
            'Rank'?: {
              'Tier'?: number;
              'Division'?: number;
            };
            'Wins'?: number;
            'Losses'?: number;
          };
        };
      }>(`/val/rank/v1/players/${encodeURIComponent(puuid)}/competitive`);

      if (!response.RANKED?.Competitive?.Rank) return null;

      const tier = this.rankTierToString(response.RANKED.Competitive.Rank.Tier ?? 0);
      const rankTier = response.RANKED.Competitive.Rank.Division ?? 0;

      return { tier, rankTier };
    } catch (error) {
      if (error instanceof Error && error.message.includes('404')) {
        return null;
      }
      logger.error('Error al obtener rango de Valorant', { puuid, error });
      return null;
    }
  }

  /** Fetch del historial de partidas desde la API de Riot/Valorant**.
   */
  private async fetchPlayerMatchHistory(puuid: string, count: number): Promise<any[]> {
    // Usar el endpoint de League para obtener IDs de partidas
    const matchIds = await this.client.request<string[]>(
      `/lol/match/v5/matches/by-puuid/${encodeURIComponent(puuid)}/ids?start=0&count=${count}`,
    );

    // Para cada matchId, obtener los detalles y filtrar por Valorant
    const matches: any[] = [];
    for (const matchId of matchIds) {
      try {
        const detail = await this.client.request<any>(
          `/lol/match/v5/matches/${encodeURIComponent(matchId)}`,
        );
        // Verificar si es una partida de Valorant por el gameMode
        const gameMode = detail?.gameMode || '';
        if (gameMode.toLowerCase().includes('valorant') || detail?.gameVersion?.includes('Valorant')) {
          matches.push(detail);
        }
      } catch {
        // Ignorar errores de partidas no encontradas
      }
    }

    return matches;
  }

  /** Normaliza los resultados del historial de partidas**.
   */
  private normalizeMatchHistory(history: any[], puuid: string): ValorantMatch[] {
    if (!Array.isArray(history)) return [];

    return history
      .filter((match) => match?.info?.participants?.some?.((p: any) => p.puuid === puuid))
      .slice(0, 20)
      .map((match: any) => this.normalizeMatchToPlayer(match, puuid));
  }

  /** Normaliza los detalles de una partida a formato de jugador**.
   */
  private normalizeMatchToPlayer(match: any, puuid: string): ValorantMatch {
    const info = match?.info || {};
    const participants = info?.participants || [];
    const player = participants.find((p: any) => p.puuid === puuid);

    const mapId = info?.mapId || 2;
    const map = VALORANT_MAPS[mapId] || 'Ascent';

    return {
      matchId: match?.metadata?.matchId || '',
      gameMode: info?.gameMode || 'Unrated',
      map,
      gameVersion: info?.gameVersion || '',
      gameCreation: info?.gameCreation || 0,
      gameDuration: info?.gameDuration || 0,
      winningTeam: info?.teams?.find((t: any) => t?.win)?.teamId || 1,
      player: {
        puuid: player?.puuid || puuid,
        name: player?.name || 'Desconocido',
        agent: player?.agent || 'Desconocido',
        kills: player?.kills || 0,
        deaths: player?.deaths || 0,
        assists: player?.assists || 0,
        acs: player?.acs || 0,
        score: player?.score || 0,
        teamId: player?.teamId || 1,
        won: player?.win || false,
      },
    };
  }

  /** Normaliza los detalles de una partida**.
   */
  private normalizeMatchDetail(detail: any): ValorantMatch | null {
    if (!detail?.players) return null;

    const info = detail;
    const mapId = info?.stats?.map || 2;
    const map = VALORANT_MAPS[mapId] || 'Ascent';

    // El primer jugador del equipo ganador
    const winningTeam = info?.teams?.find((t: any) => t?.won)?.teamId || 1;

    return {
      matchId: info.matchId || '',
      gameMode: info.gameMode || 'Unrated',
      map,
      gameVersion: info.gameVersion || '',
      gameCreation: info?.stats?.gameCreation || 0,
      gameDuration: info?.stats?.gameLength || 0,
      winningTeam,
      player: {
        puuid: '',
        name: 'Partida completa',
        agent: 'Team',
        kills: 0,
        deaths: 0,
        assists: 0,
        acs: 0,
        score: 0,
        teamId: winningTeam,
        won: true,
      },
    };
  }

  /** Convierte el número de tier a string legible**.
   */
  private rankTierToString(rank: number): string {
    const tiers = ['Unranked', 'Iron', 'Bronze', 'Silver', 'Gold', 'Platinum', 'Emerald', 'Diamond', 'Immortal', 'Radiant'];
    return tiers[rank] || 'Unranked';
  }
}
