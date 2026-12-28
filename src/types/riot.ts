export interface RiotAccount {
  puuid: string;
  gameName: string;
  tagLine: string;
}

export interface SummonerInfo {
  puuid: string;
  profileIconId: number;
  summonerLevel: number;
  revisionDate: number;
}

export interface LeagueEntry {
  queueType: string;
  tier: string;
  rank: string;
  leaguePoints: number;
  wins: number;
  losses: number;
  hotStreak?: boolean;
  veteran?: boolean;
  freshBlood?: boolean;
  inactive?: boolean;
}

export type RankedQueueType = 'RANKED_SOLO_5x5' | 'RANKED_FLEX_SR';

export interface RankSnapshot {
  puuid: string;
  queueType: RankedQueueType;
  tier: string | null;
  division: string | null;
  leaguePoints: number;
  wins: number;
  losses: number;
}

export interface ChampionMastery {
  puuid?: string;
  championId: number;
  championLevel: number;
  championPoints: number;
  lastPlayTime?: number;
  chestGranted?: boolean;
  tokensEarned?: number;
}

export interface ActiveGameParticipant {
  puuid: string;
  teamId: number;
  championId: number;
  riotId?: string;
  summonerName?: string;
  spell1Id?: number;
  spell2Id?: number;
  bot?: boolean;
  profileIconId?: number;
}

export interface ActiveGame {
  gameId: number;
  gameType?: string;
  gameStartTime: number;
  gameLength?: number;
  mapId?: number;
  gameMode?: string;
  gameQueueConfigId?: number;
  participants: ActiveGameParticipant[];
}

export interface MatchParticipant {
  puuid: string;
  teamId: number;
  championId: number;
  championName?: string;
  teamPosition?: string;
  individualPosition?: string;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  totalDamageDealtToChampions: number;
  visionScore: number;
  totalMinionsKilled?: number;
  neutralMinionsKilled?: number;
}

export interface MatchTeam {
  teamId: number;
  win: boolean;
}

export interface MatchInfo {
  gameCreation: number;
  /** Segundos en partidas recientes; se normaliza por si Riot devuelve milisegundos. */
  gameDuration: number;
  gameId: number;
  gameMode: string;
  gameType: string;
  gameVersion: string;
  queueId: number;
  participants: MatchParticipant[];
  teams: MatchTeam[];
}

export interface MatchDetails {
  metadata: {
    matchId: string;
    participants: string[];
  };
  info: MatchInfo;
}

// ── Tipos de VALORANT ─────────────────────────────────────────────────────────

/** Agentes de Valorant (valores canónicos)**. */
export type ValorantAgent =
  | 'Jett' | 'Reyna' | 'Raze' | 'Phoenix' | 'Sage' | 'Sova' | 'Killjoy' | 'Cypher'
  | 'Omen' | 'Brimstone' | 'Viper' | 'Astra' | 'Neon' | 'Chamber' | 'Fade'
  | 'Harbor' | 'Gekko' | 'Deadlock' | 'iso' | 'KAY/O' | 'Pearl' | 'Radianth'
  | 'Yoru' | 'Skye' | 'Wings' | 'Lurker' | 'Moonwalker' | 'Tether' | 'Grapple'
  | 'Breach' | 'Freak' | 'Hexed' | 'Memento' | 'Parasite' | 'Reverie' | 'Sunder'
  | 'Viper' | 'Ymir' | 'Zephyr' | 'Arachnid' | 'Bones' | 'Crow' | 'Fang'
  | 'Glitch' | 'Hush' | 'Ink' | 'Jolt' | 'Knockout' | 'Lift' | 'Melt'
  | 'Nox' | 'Orca' | 'Pulse' | 'Quake' | 'Rift' | 'Spark' | 'Tide'
  | 'Umbral' | 'Vortex' | 'Wisp' | 'Xenon' | 'Yield' | 'Zing';

/** Mapas de Valorant**. */
export type ValorantMap =
  | 'Ascent' | 'Bind' | 'Haven' | 'Icebox' | 'Split' | 'Shoreline' | 'Breeze'
  | 'Fracture' | 'Pearl' | 'Portals' | 'Abyss' | 'Lotus' | 'Voyager' | 'Lempicka';

/**
 * Modos de partida**. Incluye los modos de rotación actuales (Swiftplay,
 * Storm, Maximum): el poller de VALORANT NO filtra por modo — todas las
 * partidas que devuelve HenrikDev se publican (Swiftplay incluido).
 */
export type ValorantMode =
  | 'Competitive'
  | 'Unrated'
  | 'Rapid'
  | 'Swiftplay'
  | 'Storm'
  | 'Maximum'
  | 'Spike Rush'
  | 'Deathmatch'
  | 'Escalation'
  | 'Team Deathmatch'
  | 'TGA';

/** Estado de rango de Valorant**. */
export type ValorantRank = 'Radiant' | 'Immortal' | 'Diamond' | 'Platinum' | 'Gold' | 'Silver' | 'Bronze' | 'Iron' | 'Unrated';

/** Estado de rango de Valorant con división numérica**. */
export interface ValorantRankState {
  puuid: string;
  tier: ValorantRank;
  rankTier: number; // 0-8 para Iron I a Radiant
  updated_at: string;
}

/** Estadísticas de un jugador en una partida**. */
export interface ValorantPlayerStats {
  puuid: string;
  name: string; // Riot ID o name#tag
  agent: ValorantAgent | null;
  kills: number;
  deaths: number;
  assists: number;
  acs: number; // Average Combat Score
  score: number;
  headshots?: number;
  bodyshots?: number;
  legshots?: number;
  spikes_planted?: number;
  spikes_defused?: number;
  assists_plants?: number;
  assists_defuses?: number;
  damage_without_shield?: number;
  damage_shield?: number;
  kills_walking?: number;
  kills_snap_shots?: number;
  kills_adjacent?: number;
  kills_lethal?: number;
}

/** Equipo completo de una partida**. */
export interface ValorantTeam {
  team_id: number; // 1 o 2
  won: boolean;
  score: number; // rounds ganados
  players: ValorantPlayerStats[];
}

/** Partida de Valorant completa**. */
export interface ValorantMatchDetails {
  match_id: string;
  game_mode: ValorantMode;
  map: ValorantMap;
  game_version: string;
  teams: [ValorantTeam, ValorantTeam];
  game_creation: number; // epoch ms
  game_duration: number; // segundos
  winning_team: number; // 1 o 2
}

/** Participante de Valorant con datos básicos**. */
export interface ValorantPlayerBasic {
  puuid: string;
  riot_id: string; // name#tag
  is_teammate: boolean;
}
