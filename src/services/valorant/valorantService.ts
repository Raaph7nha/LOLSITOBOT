import { CACHE_TTL } from '../../config/constants.js';
import type { RiotAccount, ValorantMode } from '../../types/riot.js';
import type { CacheService } from '../cacheService.js';
import { RiotApiError, esErrorUuidInvalido } from '../riot/riotApiError.js';
import { ValorantClient, isUuidV4OrStandard } from './valorantClient.js';
import { logger } from '../../utils/logger.js';
import { advertenciaThrottled } from '../../utils/logThrottle.js';

/**
 * Servicio de VALORANT sobre la API oficial de HenrikDev
 * (`https://api.henrikdev.xyz`, región/affinity `latam`).
 *
 * Migración desde los endpoints oficiales de Riot:
 * - Los endpoint `/val/...` de Riot devuelven 403 con keys personales y
 *   `valorantClient` llamaba a `/lol/match/v5/...` consumiendo el rate limit
 *   de LoL. Ahora TODO el tráfico de Valorant pasa por HenrikDev
 *   (header `Authorization`, capa gratuita de 30 peticiones/minuto espaciadas
 *   por `ValorantClient`).
 * - El historial de HenrikDev ya trae cada partida COMPLETA (`metadata`,
 *   `players.all_players`, `teams`), así que el poller no necesita una segunda
 *   llamada de "detalles" por partida.
 *
 * Endpoints usados (región `latam`):
 * - Cuenta / PUUID: `GET /valorant/v1/account/{name}/{tag}`
 * - Historial: `GET /valorant/v3/matches/latam/{name}/{tag}?size=5`
 * - MMR competitivo: `GET /valorant/v1/mmr/latam/{name}/{tag}`
 *
 * `gameName` y `tagLine` siempre viajan con `encodeURIComponent` (soporta
 * símbolos Unicode como `ツ` y TAG con espacios).
 */

/** Affinity (región) de HenrikDev para Valorant; `latam` = Latinoamérica. */
const DEFAULT_AFFINITY = 'latam';

/**
 * Segmento de URL seguro para name/TAG: normaliza a **NFC** antes de codificar.
 * Los nicks con caracteres compuestos (p. ej. `R4phツ#0523` o nombres con
 * acentos) pueden llegar en forma NFD (descompuesta) desde clientes o BD; sin
 * normalizar, la misma cuenta producía dos endpoints distintos (y 404 por
 * descomposición). `encodeURIComponent` cubre espacios y símbolos (`ツ`, `x
 * ZOE`, etc.).
 */
function segmentoNfc(valor: string): string {
  return encodeURIComponent(valor.normalize('NFC'));
}

/** Clave de caché normalizada (NFC + minúsculas) para consultas por name+TAG. */
function claveNameTag(gameName: string, tagLine: string): string {
  const nfc = gameName.normalize('NFC').toLowerCase();
  const tag = tagLine.normalize('NFC').toLowerCase();
  return `${nfc}:${tag}`;
}

/**
 * ACS real POR RONDA: en HenrikDev `v3/matches`, `stats.score` es el puntaje
 * total de combate de la partida ENTERA (p. ej. 6226 en un 13-9), así que se
 * divide entre las rondas jugadas (`roundsWon + roundsLost`, mínimo 1) para
 * obtener el ACS verdadero (6226/22 → 283, no 6226). Guarda las anomalías de
 * la API (valores no finitos/negativos → 0): nunca devuelve NaN.
 */
export function calcularAcsPorRonda(
  score: number,
  roundsWon: number | null | undefined,
  roundsLost: number | null | undefined,
): number {
  const totalRounds = Math.max(1, (roundsWon ?? 0) + (roundsLost ?? 0));
  const scoreSeguro = Number.isFinite(score) && score > 0 ? score : 0;
  return Math.round(scoreSeguro / totalRounds);
}

/**
 * Modos de partida conocidos (names legacy de HenrikDev). Incluye los modos
 * de rotación (Swiftplay, Storm, Maximum): se reconocen para etiquetar la
 * partida correctamente — el poller NO filtra por modo, así que Swiftplay y
 * cualquier otro modo se publican igual.
 */
const VALORANT_MODE_NAMES: ReadonlySet<string> = new Set([
  'Competitive',
  'Unrated',
  'Rapid',
  'Swiftplay',
  'Storm',
  'Maximum',
  'Spike Rush',
  'Deathmatch',
  'Escalation',
  'Team Deathmatch',
  'TGA',
]);

/** Partida de Valorant en el formato interno (la consumen reportes y crónicas). */
export interface ValorantMatch {
  matchId: string;
  gameMode: ValorantMode;
  /**
   * Nombre del mapa TAL CUAL lo devuelve HenrikDev: se acepta cualquier mapa
   * válido (incluyendo `Summit` y mapas futuros) SIN listas negras ni
   * validación por conjunto — el nombre viaja directo al reporte/crónica.
   * `'Desconocido'` solo si la partida no trae mapa.
   */
  map: string;
  gameVersion: string;
  gameCreation: number;
  gameDuration: number;
  winningTeam: number;
  /** Rondas ganadas por el equipo del jugador (`teams.red/blue.rounds_won`). */
  roundsWon?: number | null;
  /** Rondas perdidas por el equipo del jugador (`teams.red/blue.rounds_lost`). */
  roundsLost?: number | null;
  /**
   * Match MVP: el jugador objetivo tiene el score de combate más alto de la
   * partida (`players.all_players[].stats.score`). Lo usa la curaduría del
   * foro `cronicas-valorant`.
   */
  esMvp?: boolean;
  /**
   * Arte oficial del agente del jugador (`players.all_players[].assets.agent.
   * full`, URL https) — portada válida de la tarjeta del foro. `null` si
   * HenrikDev no la trae: el post del foro se omite (fallback limpio a
   * `reportes-valorant`) para evitar tarjetas en blanco.
   */
  agentArtUrl?: string | null;
  /**
   * Retrato del jugador (`displayIcon` del agente o `assets.agent.bust`),
   * para thumbnails del embed de reporte.
   */
  playerImageUrl?: string | null;
  player: {
    puuid: string;
    name: string;
    agent: string;
    kills: number;
    deaths: number;
    assists: number;
    /**
     * ACS real POR RONDA = `Math.round(stats.score / totalRounds)` (el
     * `stats.score` de HenrikDev es el puntaje total de la partida: 6226 en un
     * 13-9 → 283). `score` conserva el total bruto para el cálculo de MVP y
     * diagnósticos, de modo que reporte, tarjeta y BD quedan alineados.
     */
    acs: number;
    score: number;
    /** Daño total infligido (HenrikDev `damage_made`); null si no viene. */
    damage?: number | null;
    /**
     * Primeras sangres del jugador: stats extra OPCIONALES que solo se
     * muestran cuando HenrikDev las envía (`first_bloods`/`firstBloods`).
     */
    primerasSangres?: number | null;
    /** Spike plantadas (opcional: `plants`/`spikes_planted`). */
    plantadas?: number | null;
    /** Spike desactivadas (opcional: `defuses`/`spikes_defused`). */
    desactivadas?: number | null;
    teamId: number;
    won: boolean;
    /**
     * Empate: rondas del equipo del jugador empatadas con las del rival
     * (`rounds_won === rounds_lost`). El poller publica Victoria/Derrota/
     * Empate; en BD se guarda como `win = 2`.
     */
    draw: boolean;
  };
}

// ── Tipos de respuesta de HenrikDev (solo los campos que se consumen) ────────

/** Respuesta de `GET /valorant/v1/account/{name}/{tag}`. */
interface HenrikAccountV1Response {
  status?: number;
  data?: {
    puuid?: string;
    name?: string;
    tag?: string;
    region?: string;
    account_level?: number;
  } | null;
}

/** Respuesta de `GET /valorant/v3/matches/{affinity}/{name}/{tag}`. */
interface HenrikMatchesV3Response {
  status?: number;
  data?: HenrikMatchesV3Match[] | null;
}

interface HenrikMatchesV3Match {
  is_available?: boolean;
  metadata?: {
    matchid?: string;
    /** Unix en SEGUNDOS (el formato interno usa milisegundos). */
    game_start?: number;
    game_length?: number;
    game_version?: string;
    map?: string | null;
    mode?: string | null;
    mode_id?: string;
    rounds_played?: number;
    region?: string | null;
  } | null;
  players?: {
    all_players?: HenrikMatchesV3Player[];
    /** Miembros del equipo rojo (alineación fiable de rondas/equipo). */
    red?: HenrikMatchesV3Player[];
    /** Miembros del equipo azul (alineación fiable de rondas/equipo). */
    blue?: HenrikMatchesV3Player[];
  } | null;
  teams?: {
    red?: HenrikMatchesV3Team | null;
    blue?: HenrikMatchesV3Team | null;
  } | null;
}

interface HenrikMatchesV3Player {
  puuid?: string;
  name?: string;
  tag?: string;
  /** 'Red' | 'Blue'. */
  team?: string;
  /** Agente del jugador (nombre). */
  character?: string | null;
  /** Arte oficial del agente (portada de la tarjeta del foro). */
  assets?: {
    agent?: {
      small?: string | null;
      bust?: string | null;
      full?: string | null;
      killfeed?: string | null;
    } | null;
  } | null;
  stats?: {
    score?: number;
    kills?: number;
    deaths?: number;
    assists?: number;
    /**
     * Stats extra OPCIONALES: HenrikDev no los documenta por jugador, así que
     * se parsean de forma defensiva (varios nombres candidatos) y el embed los
     * muestra SOLO cuando la API realmente los envía.
     */
    first_bloods?: number | null;
    firstBloods?: number | null;
    plants?: number | null;
    spikes_planted?: number | null;
    defuses?: number | null;
    spikes_defused?: number | null;
  } | null;
  /** Daño total infligido por el jugador (esquema HenrikDev `damage_made`). */
  damage_made?: number | null;
}

interface HenrikMatchesV3Team {
  has_won?: boolean | null;
  rounds_won?: number | null;
  rounds_lost?: number | null;
}

/** Respuesta de `GET /valorant/v1/mmr/{affinity}/{name}/{tag}`. */
interface HenrikMmrV1Response {
  status?: number;
  data?: {
    currenttier?: number;
    currenttierpatched?: string;
    ranking_in_tier?: number;
    elo?: number;
    name?: string;
    tag?: string;
  } | null;
}

/**
 * Rango competitivo de VALORANT ya normalizado (HenrikDev `v1/mmr`):
 * `etiqueta` es el texto completo de Riot (`currenttierpatched`, p. ej.
 * `Gold 2`); `tier`/`rankTier` son el tier legible y los puntos de rango
 * (RR); `elo` es el MMR numérico (null si la API no lo trae).
 */
export interface ValorantRankInfo {
  /** Etiqueta completa de Riot (`currenttierpatched`); null si no viene. */
  etiqueta: string | null;
  /** Tier legible (Iron…Radiant/Unranked). */
  tier: string;
  /** Puntos de rango dentro del tier (`ranking_in_tier`). */
  rankTier: number;
  /** MMR numérico (`elo`); null si la API no lo trae. */
  elo: number | null;
}

/** Servicio para consultar cuentas, partidas y rango de VALORANT vía HenrikDev. */
export class ValorantService {
  constructor(
    private readonly client: ValorantClient,
    private readonly cache: CacheService,
    /** Affinity/región de HenrikDev (`latam` = Latinoamérica). */
    private readonly affinity: string = DEFAULT_AFFINITY,
  ) {}

  /**
   * Resuelve un Riot ID (`Nombre#TAG`) a su PUUID universal vía HenrikDev
   * (`GET /valorant/v1/account/{name}/{tag}`): sirve para cuentas EXCLUSIVAS
   * de VALORANT (no tienen invocador de LoL). Devuelve null si HenrikDev
   * confirma 404 (la cuenta no existe); los errores de red/API se propagan
   * para que el llamador decida el best-effort. Lo usa la vinculación de
   * VALORANT en `/vincular`.
   *
   * Cada fallo se loguea con el estado HTTP exacto (404/429/401…) y el
   * endpoint consultado.
   */
  async getAccountByRiotId(gameName: string, tagLine: string): Promise<RiotAccount | null> {
    const endpoint = `/valorant/v1/account/${segmentoNfc(gameName)}/${segmentoNfc(tagLine)}`;
    const key = `henrik:account:${claveNameTag(gameName, tagLine)}`;
    return this.cache.getOrSet(key, CACHE_TTL.accountSeconds, async () => {
      try {
        const response = await this.client.request<HenrikAccountV1Response>(endpoint);
        const data = response?.data;
        if (!data?.puuid) return null;
        return {
          puuid: data.puuid,
          gameName: data.name ?? gameName,
          tagLine: data.tag ?? tagLine,
        };
      } catch (error) {
        if (error instanceof RiotApiError) {
          // Diagnóstico interno: estado HTTP exacto + endpoint consultado
          // (404 = cuenta inexistente → null; 429/401/red → se propaga).
          logger.warn('HenrikDev rechazó la validación de cuenta de VALORANT', {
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

  /**
   * Resuelve la identidad ACTUAL de una cuenta de VALORANT a partir de su
   * PUUID universal (`GET /valorant/v1/by-puuid/account/{puuid}`): sobrevive
   * a los cambios de nick en Riot (el PUUID no cambia, el `Nombre#TAG` sí).
   *
   * La usa el poller (`valorantWorker`) cuando el historial por name+TAG
   * devuelve 404/vacío: refresca `linked_users.valorant_riot_id` con la
   * identidad vigente y reintenta la consulta SIN perder reportes (la dedup
   * de partidas es `match_id + puuid`, y el PUUID permanece estable).
   *
   * Un identificador que NO es un UUID estándar (p. ej. un PUUID largo de
   * LoL heredado por un backfill) nunca se consulta por `by-puuid`: HenrikDev
   * respondería 400 `Invalid UUID/PUUID` (code 43) en cada ciclo. En ese caso
   * se omite la llamada (log throttled) y se devuelve null para que el
   * llamador caiga al fallback por `gameName`/`tagLine`.
   *
   * Devuelve null si HenrikDev confirma 404 (PUID inexistente); los errores
   * de red/API se propagan para que el llamador decida el best-effort.
   */
  async getAccountByPuuid(puuid: string): Promise<RiotAccount | null> {
    if (!isUuidV4OrStandard(puuid)) {
      // Identificador heredado/dañado: omitir la llamada por PUUID y avisar
      // UNA vez por valor (throttle 30 min) para no inundar los logs de Render.
      advertenciaThrottled(
        `uuid-invalido:account:${puuid.slice(0, 32)}`,
        '[valorant] Identificador guardado no es un UUID válido; se omite by-puuid/account (usa el fallback name+TAG)',
        { puuid: puuid.slice(0, 64) },
      );
      return null;
    }
    const endpoint = `/valorant/v1/by-puuid/account/${encodeURIComponent(puuid)}`;
    const key = `henrik:account-puuid:${puuid}`;
    return this.cache.getOrSet(key, CACHE_TTL.accountSeconds, async () => {
      try {
        const response = await this.client.request<HenrikAccountV1Response>(endpoint);
        const data = response?.data;
        if (!data?.puuid) return null;
        return {
          puuid: data.puuid,
          gameName: data.name ?? '',
          tagLine: data.tag ?? '',
        };
      } catch (error) {
        // 400 `Invalid UUID/PUUID` (code 43): error NO reintentable con el
        // identificador guardado → null + log throttled (sin WARN por ciclo).
        if (esErrorUuidInvalido(error)) {
          advertenciaThrottled(
            `uuid-invalido:account:${puuid.slice(0, 32)}`,
            '[valorant] HenrikDev rechazó el PUUID guardado (400 Invalid UUID/PUUID); se omite la consulta por PUUID',
            { puuid: puuid.slice(0, 64), code: error.code },
          );
          return null;
        }
        if (error instanceof RiotApiError) {
          if (error.status === 404) return null;
          logger.warn('HenrikDev rechazó la consulta de cuenta de VALORANT por PUUID', {
            endpoint: error.endpoint,
            status: error.status,
            kind: error.kind,
            detail: error.detail,
          });
        }
        throw error;
      }
    });
  }

  /**
   * Historial de partidas recientes vía HenrikDev
   * .
   * ENDPOINT PRIORITARIO POR PUID: cuando hay `targetPuuid` se consulta
   * `GET /valorant/v3/by-puuid/matches/{affinity}/{puuid}?size=` — el PUID es
   * estable y la consulta sobrevive a cambios de nick en Riot (nicks
   * especiales como `R4phツ#0523` dejaban de resolver por name+TAG). El
   * nombre+TAG queda como fallback para cuentas sin PUID resuelto y se
   * normaliza a NFC + `encodeURIComponent` (`segmentoNfc`).
   *
   * A diferencia de la integración Riot anterior NO consume el rate limit de
   * `/lol/match/v5`: cada partida llega COMPLETA (`metadata`,
   * `players.all_players`, `teams`), así que el poller no necesita una
   * segunda llamada de detalles.
   *
   * NO se filtra por modo de juego: `swiftplay` (case-insensitive), storm,
   * maximum, competitive, etc. se incluyen todos — solo se omiten las
   * partidas que HenrikDev marca `is_available: false` o sin metadata/
   * jugadores (cada omisión se loguea en DEBUG con su motivo).
   *
   * `targetPuuid` además extrae las estadísticas del jugador objetivo dentro
   * de cada partida (fallback: Riot ID name+TAG, sin distinguir mayúsculas).
   * Se omiten las partidas no disponibles (`is_available: false`) o sin
   * metadata/jugadores. Nunca lanza: un fallo de API devuelve `[]` (el poller
   * reintenta en el tick; un 429 de una cuenta no detiene el ciclo).
   */
  async getMatchHistory(
    gameName: string,
    tagLine: string,
    size: number = 5,
    targetPuuid: string | null = null,
    fresh: boolean = false,
  ): Promise<ValorantMatch[]> {
    // HenrikDev limita `size` a 10 por petición.
    const safeSize = Math.min(10, Math.max(1, Math.trunc(size)));

    // Endpoint por PUID (prioritario) o por name+TAG (fallback, NFC+URL-safe).
    // Un PUID que no es un UUID estándar (heredado de LoL, dañado) jamás se
    // consulta por `by-puuid` (400 `Invalid UUID/PUUID` code 43 en cada
    // ciclo): se cae al fallback name+TAG con un aviso throttled.
    const puuidValido =
      targetPuuid !== null && targetPuuid !== '' && isUuidV4OrStandard(targetPuuid);
    if (targetPuuid !== null && targetPuuid !== '' && !puuidValido) {
      advertenciaThrottled(
        `uuid-invalido:matches:${targetPuuid.slice(0, 32)}`,
        '[valorant] PUID guardado no es un UUID válido; el historial se consulta por name+TAG (fallback)',
        { gameName, tagLine, puuid: targetPuuid.slice(0, 64) },
      );
    }
    const porPuuid = puuidValido;
    const endpoint = porPuuid
      ? `/valorant/v3/by-puuid/matches/${this.affinity}/${encodeURIComponent(targetPuuid as string)}?size=${safeSize}`
      : `/valorant/v3/matches/${this.affinity}/${segmentoNfc(gameName)}/${segmentoNfc(tagLine)}?size=${safeSize}`;
    const key = porPuuid
      ? `henrik:matches:puuid:${this.affinity}:${targetPuuid}:${safeSize}`
      : `henrik:matches:name:${this.affinity}:${claveNameTag(gameName, tagLine)}:${safeSize}`;

    return this.cache.getOrSet(
      key,
      CACHE_TTL.matchIdsSeconds,
      async () => {
        try {
          const response = await this.client.request<HenrikMatchesV3Response>(endpoint);
          const matches = Array.isArray(response?.data) ? response.data : [];
          const normalizadas: ValorantMatch[] = [];
          for (const match of matches) {
            const partida = this.normalizeHenrikMatch(match, targetPuuid, gameName, tagLine);
            if (partida) normalizadas.push(partida);
          }
          return normalizadas;
        } catch (error) {
          if (error instanceof RiotApiError && error.status === 404) {
            // HenrikDev 404 (códigos internos 23/24: jugador sin partidas
            // recientes o cuenta inexistente) es un estado NORMAL para el
            // poller: DEBUG silencioso y se continúa con el siguiente jugador
            // (sin ERROR ruidoso en los logs de producción).
            logger.debug('HenrikDev 404 para un jugador de VALORANT (sin partidas o cuenta no encontrada)', {
              gameName,
              tagLine,
              detail: error.detail,
            });
            return [];
          }
          if (esErrorUuidInvalido(error)) {
            // Defensa adicional: el guard de arriba ya evita la llamada con un
            // UUID inválido; si HenrikDev aun así responde 400 code 43, se
            // loguea throttled y el ciclo continúa (sin ERROR por ciclo).
            advertenciaThrottled(
              `uuid-invalido:matches:${(targetPuuid ?? '').slice(0, 32)}`,
              '[valorant] HenrikDev respondió 400 Invalid UUID/PUUID; el ciclo continúa sin historial por PUID',
              { gameName, tagLine, code: error.code },
            );
            return [];
          }
          logger.error('Error al obtener historial de Valorant (HenrikDev)', {
            gameName,
            tagLine,
            error,
          });
          return [];
        }
      },
      { force: fresh },
    );
  }

  /**
   * MMR competitivo de un jugador vía HenrikDev
   * (`GET /valorant/v1/mmr/{affinity}/{name}/{tag}`). Devuelve `{ tier,
   * rankTier }` o null si no tiene rango / la API falla (nunca lanza).
   */
  async getPlayerRank(
    gameName: string,
    tagLine: string,
  ): Promise<ValorantRankInfo | null> {
    const endpoint = `/valorant/v1/mmr/${this.affinity}/${segmentoNfc(gameName)}/${segmentoNfc(tagLine)}`;
    const key = `henrik:mmr:${this.affinity}:${claveNameTag(gameName, tagLine)}`;
    return this.cache.getOrSet(key, CACHE_TTL.leagueSeconds, async () => {
      try {
        const response = await this.client.request<HenrikMmrV1Response>(endpoint);
        const data = response?.data;
        if (!data || typeof data.currenttier !== 'number') return null;
        return {
          etiqueta: data.currenttierpatched?.trim() || null,
          tier: this.rankTierToString(data.currenttier),
          rankTier: data.ranking_in_tier ?? 0,
          elo: typeof data.elo === 'number' && Number.isFinite(data.elo) ? data.elo : null,
        };
      } catch (error) {
        if (error instanceof RiotApiError && error.status === 404) return null;
        logger.error('Error al obtener rango de Valorant (HenrikDev)', { gameName, tagLine, error });
        return null;
      }
    });
  }

  /**
   * MMR competitivo por PUUID universal (`GET
   * /valorant/v1/by-puuid/mmr/{affinity}/{puuid}`): sobrevive a cambios de
   * nick en Riot (el PUUID es estable). Lo prefiere `/perfil` cuando la
   * cuenta tiene PUID; devuelve null si no tiene rango / la API falla (nunca
   * lanza).
   */
  async getPlayerRankByPuuid(puuid: string): Promise<ValorantRankInfo | null> {
    if (!isUuidV4OrStandard(puuid)) {
      // Mismo criterio que getAccountByPuuid: omitir la llamada por PUID
      // inválido (400 code 43) y dejar que el llamador use name+TAG.
      advertenciaThrottled(
        `uuid-invalido:mmr:${puuid.slice(0, 32)}`,
        '[valorant] Identificador guardado no es un UUID válido; se omite by-puuid/mmr (usa el fallback name+TAG)',
        { puuid: puuid.slice(0, 64) },
      );
      return null;
    }
    const endpoint = `/valorant/v1/by-puuid/mmr/${this.affinity}/${encodeURIComponent(puuid)}`;
    const key = `henrik:mmr-puuid:${this.affinity}:${puuid}`;
    return this.cache.getOrSet(key, CACHE_TTL.leagueSeconds, async () => {
      try {
        const response = await this.client.request<HenrikMmrV1Response>(endpoint);
        const data = response?.data;
        if (!data || typeof data.currenttier !== 'number') return null;
        return {
          etiqueta: data.currenttierpatched?.trim() || null,
          tier: this.rankTierToString(data.currenttier),
          rankTier: data.ranking_in_tier ?? 0,
          elo: typeof data.elo === 'number' && Number.isFinite(data.elo) ? data.elo : null,
        };
      } catch (error) {
        if (error instanceof RiotApiError && error.status === 404) return null;
        logger.error('Error al obtener rango de Valorant por PUUID (HenrikDev)', { puuid, error });
        return null;
      }
    });
  }

  /**
   * Mapea una partida v3 de HenrikDev al formato interno `ValorantMatch`:
   * `metadata` (matchid, game_start en segundos → ms, mapa, modo, versión),
   * `players.all_players` (jugador objetivo por PUUID o name+TAG) y `teams`
   * (equipo rojo/azul: `has_won`, `rounds_won`, `rounds_lost`).
   */
  private normalizeHenrikMatch(
    match: HenrikMatchesV3Match | undefined,
    targetPuuid: string | null,
    gameName: string,
    tagLine: string,
  ): ValorantMatch | null {
    if (!match) return null;
    if (match.is_available === false) {
      // Diagnóstico: HenrikDev aún no tiene los datos de esta partida
      // (típico en modos de poca población). Se omite SIN ERROR ruidoso.
      logger.debug('[valorant] Partida omitida (is_available = false)', {
        matchId: match.metadata?.matchid ?? null,
        modo: match.metadata?.mode ?? null,
        gameName,
        tagLine,
      });
      return null;
    }
    const metadata = match.metadata;
    const players = match.players?.all_players;
    if (!metadata?.matchid || !Array.isArray(players) || players.length === 0) {
      logger.debug('[valorant] Partida omitida (sin metadata o sin jugadores)', {
        matchId: metadata?.matchid ?? null,
        modo: metadata?.mode ?? null,
      });
      return null;
    }

    // Jugador objetivo: PUUID si se proveyó; fallback Riot ID (case-insensitive).
    const jugador =
      (targetPuuid ? players.find((p) => p.puuid === targetPuuid) : undefined) ??
      players.find(
        (p) =>
          p.name?.toLowerCase() === gameName.toLowerCase() &&
          p.tag?.toLowerCase() === tagLine.toLowerCase(),
      );
    if (!jugador) {
      // Diagnóstico: el Riot ID vinculado no aparece entre los jugadores de
      // la partida (cambio de nombre/TAG, cuenta distinta, etc.).
      logger.debug('[valorant] Partida omitida (jugador objetivo no encontrado)', {
        matchId: metadata.matchid,
        modo: metadata.mode ?? null,
        targetPuuid,
        gameName,
        tagLine,
      });
      return null;
    }

    // Alineación de equipo: pertenencia a las listas `players.red`/`players.
    // blue` (fiable) con fallback al string `team`. Evita que las rondas se
    // mostren invertidas cuando `team` viene ausente o desalineado.
    const redArr = Array.isArray(match.players?.red) ? match.players?.red ?? [] : [];
    const blueArr = Array.isArray(match.players?.blue) ? match.players?.blue ?? [] : [];
    const enRoja = redArr.some((p) => p.puuid === jugador.puuid);
    const enAzul = blueArr.some((p) => p.puuid === jugador.puuid);
    const esRoja = enRoja || (!enAzul && (jugador.team ?? '').toLowerCase() === 'red');
    const equipo = esRoja ? match.teams?.red : match.teams?.blue;
    const equipoGano = equipo?.has_won === true;

    const stats = jugador.stats;

    // Guardas numéricas: valores no finitos (anomalías de la API) → 0/null,
    // para que K/D/A y ACS nunca queden desalineados ni en NaN.
    const num = (valor: number | null | undefined): number =>
      typeof valor === 'number' && Number.isFinite(valor) ? valor : 0;
    const numOrNull = (valor: number | null | undefined): number | null =>
      typeof valor === 'number' && Number.isFinite(valor) ? valor : null;

    // Empate: rondas del equipo del jugador empatadas con las del rival
    // (modos no estándar). La victoria solo cuenta si no hay empate.
    const roundsWon = numOrNull(equipo?.rounds_won);
    const roundsLost = numOrNull(equipo?.rounds_lost);
    const empate = roundsWon !== null && roundsLost !== null && roundsWon === roundsLost;
    const won = equipoGano && !empate;

    // Match MVP: score de combate más alto de TODOS los jugadores de la
    // partida (empates → MVP). HenrikDev no expone "MVP" nativo.
    const scoreJugador = num(stats?.score);
    const maxScore = players.reduce(
      (maximo, otro) => Math.max(maximo, num(otro.stats?.score)),
      0,
    );
    const esMvp = scoreJugador > 0 && scoreJugador >= maxScore;

    // ACS real POR RONDA: `stats.score` es el total de la partida (6226 en un
    // 13-9 → 283). `score` conserva el bruto para el MVP.
    const acsPorRonda = calcularAcsPorRonda(scoreJugador, roundsWon, roundsLost);

    // Stats extra OPCIONALES (primeras sangres / plantadas / desactivadas):
    // solo se conservan cuando HenrikDev envía un número finito ≥ 0; el embed
    // las muestra únicamente cuando existen ("cuando existan").
    const numOpcional = (valor: number | null | undefined): number | null =>
      typeof valor === 'number' && Number.isFinite(valor) && valor >= 0 ? valor : null;
    const primerasSangres =
      numOpcional(stats?.first_bloods) ?? numOpcional(stats?.firstBloods);
    const plantadas = numOpcional(stats?.plants) ?? numOpcional(stats?.spikes_planted);
    const desactivadas =
      numOpcional(stats?.defuses) ?? numOpcional(stats?.spikes_defused);

    // Arte oficial del agente (URL https válida) para la tarjeta del foro.
    const arteAgente = jugador.assets?.agent?.full;
    const agentArtUrl =
      typeof arteAgente === 'string' && arteAgente.startsWith('https://')
        ? arteAgente
        : null;
    // Retrato del jugador (bust o small) para el thumbnail del embed de reporte.
    const bustAgente = jugador.assets?.agent?.bust ?? jugador.assets?.agent?.small;
    const playerImageUrl =
      typeof bustAgente === 'string' && bustAgente.startsWith('https://')
        ? bustAgente
        : agentArtUrl; // Fallback: usar full art como thumbnail

    return {
      matchId: metadata.matchid,
      gameMode: this.normalizarModo(metadata.mode),
      // Mapa abierto: cualquier nombre válido de HenrikDev pasa tal cual
      // (Summit, mapas nuevos, etc.) — sin listas negras ni conjuntos.
      map: (metadata.map ?? '').trim() || 'Desconocido',
      gameVersion: metadata.game_version ?? '',
      // HenrikDev entrega Unix en segundos; el formato interno usa ms.
      gameCreation: (metadata.game_start ?? 0) * 1000,
      gameDuration: metadata.game_length ?? 0,
      winningTeam: equipoGano ? (esRoja ? 1 : 2) : esRoja ? 2 : 1,
      roundsWon,
      roundsLost,
      esMvp,
      agentArtUrl,
      playerImageUrl,
      player: {
        puuid: jugador.puuid ?? targetPuuid ?? '',
        name: `${jugador.name ?? gameName}#${jugador.tag ?? tagLine}`,
        // ACS real por ronda (stats.score / rondas jugadas, mínimo 1).
        acs: acsPorRonda,
        damage: numOrNull(jugador.damage_made),
        primerasSangres,
        plantadas,
        desactivadas,
        agent: jugador.character ?? 'Desconocido',
        kills: num(stats?.kills),
        deaths: num(stats?.deaths),
        assists: num(stats?.assists),
        score: scoreJugador,
        teamId: esRoja ? 1 : 2,
        won,
        draw: empate,
      },
    };
  }

  /**
   * Modo de partida: los conocidos pasan tal cual (Swiftplay incluido — el
   * poller no filtra por modo); desconocidos → 'Unrated' con diagnóstico
   * DEBUG (ayuda a detectar modos nuevos de HenrikDev/Riot).
   */
  private normalizarModo(modo: string | null | undefined): ValorantMode {
    if (modo && VALORANT_MODE_NAMES.has(modo)) return modo as ValorantMode;
    if (modo) {
      logger.debug('[valorant] Modo de partida desconocido; se normaliza a Unrated', { modo });
    }
    return 'Unrated';
  }

  /** Convierte el número de tier a string legible (MMR v1 `currenttier`). */
  private rankTierToString(rank: number): string {
    const tiers = [
      'Unranked',
      'Iron',
      'Bronze',
      'Silver',
      'Gold',
      'Platinum',
      'Diamond',
      'Immortal',
      'Radiant',
    ];
    return tiers[rank] || 'Unranked';
  }
}
