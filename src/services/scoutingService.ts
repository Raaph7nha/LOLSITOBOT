import type { ActiveGameParticipant, RankSnapshot } from '../types/riot.js';
import { formatWinRate } from '../utils/format.js';
import { rankOrdinal, tierLabel } from '../utils/rank.js';
import type { CacheService } from './cacheService.js';
import type { DdragonService } from './ddragonService.js';
import type { RiotService } from './riot/riotService.js';

/** TTL de la caché de scouting en `api_cache` (Neon): 15 minutos. */
const SCOUT_CACHE_TTL = 15 * 60;

export interface ScoutedEnemy {
  championName: string;
  championIconUrl: string | null;
  riotId: string;
  rankLabel: string;
  ordinal: number | null;
  winRate: number | null;
  games: number;
  danger: boolean;
}

/** Ej.: `Esmeralda II (45 LP) · 54,0% WR (120P)` o `Unranked`. */
export function formatEnemyRank(rank: RankSnapshot): string {
  if (!rank.tier) return 'Unranked';
  const tier = tierLabel(rank.tier);
  const division = rank.division ? ` ${rank.division}` : '';
  const games = rank.wins + rank.losses;
  const wr = games > 0 ? formatWinRate(rank.wins, rank.losses) : '—';
  return `${tier}${division} (${rank.leaguePoints} LP) · ${wr} WR (${games}P)`;
}

/**
 * Enriquece a los enemigos de una partida con Riot ID, rango SoloQ (o Flex si está
 * Unranked en SoloQ), campeón y alerta de peligro. Cachea en Neon por 15 minutos.
 */
export class ScoutingService {
  constructor(
    private readonly riot: RiotService,
    private readonly ddragon: DdragonService,
    private readonly cache: CacheService,
  ) {}

  /** Scoutea en paralelo; el RiotClient serializa las llamadas HTTP (control de concurrencia). */
  async scoutEnemies(
    enemigos: readonly ActiveGameParticipant[],
    lobbyAvgOrdinal: number | null,
  ): Promise<ScoutedEnemy[]> {
    return Promise.all(enemigos.map((enemigo) => this.scoutOne(enemigo, lobbyAvgOrdinal)));
  }

  private async scoutOne(
    participant: ActiveGameParticipant,
    lobbyAvgOrdinal: number | null,
  ): Promise<ScoutedEnemy> {
    const [riotId, rank] = await Promise.all([
      this.getRiotId(participant),
      this.getRank(participant.puuid),
    ]);

    const catalog = await this.ddragon.getChampionCatalog();
    const champion = catalog.byKey.get(participant.championId);

    const games = rank.wins + rank.losses;
    const winRate = games > 0 ? rank.wins / games : null;
    const ordinal = rankOrdinal(rank);

    // ⚠️ si winrate ≥ 58% con ≥ 20 partidas, o rango superior al promedio del lobby.
    let danger = false;
    if (winRate !== null && winRate >= 0.58 && games >= 20) danger = true;
    if (ordinal !== null && lobbyAvgOrdinal !== null && ordinal > lobbyAvgOrdinal) danger = true;

    return {
      championName: champion?.name ?? `Campeón #${participant.championId}`,
      championIconUrl: champion?.iconUrl ?? null,
      riotId,
      rankLabel: formatEnemyRank(rank),
      ordinal,
      winRate,
      games,
      danger,
    };
  }

  private getRiotId(participant: ActiveGameParticipant): Promise<string> {
    if (participant.riotId) return Promise.resolve(participant.riotId);
    return this.cache.getOrSet(`scout:account:${participant.puuid}`, SCOUT_CACHE_TTL, async () => {
      const account = await this.riot.getAccountByPuuid(participant.puuid);
      return `${account.gameName}#${account.tagLine}`;
    });
  }

  private getRank(puuid: string): Promise<RankSnapshot> {
    return this.cache.getOrSet(`scout:rank:${puuid}`, SCOUT_CACHE_TTL, async () => {
      const rankSet = await this.riot.getRankSet(puuid);
      return rankSet.solo.tier ? rankSet.solo : rankSet.flex;
    });
  }
}
