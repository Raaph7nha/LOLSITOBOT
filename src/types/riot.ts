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
