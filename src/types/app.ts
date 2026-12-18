import type { RankSnapshot, RankedQueueType } from './riot.js';

export type RankedQueueKey = 'solo' | 'flex';

export interface RankSet {
  solo: RankSnapshot;
  flex: RankSnapshot;
}

export interface LinkedUser {
  discordId: string;
  puuid: string;
  gameName: string;
  tagLine: string;
  historyInitialized: boolean;
  linkedAt: string;
}

export type MatchReportStatus = 'pending' | 'sent' | 'ignored' | 'baseline';

export interface MatchReportRow {
  matchId: string;
  puuid: string;
  discordId: string;
  queueId: number | null;
  championId: number | null;
  win: boolean | null;
  playedAt: number | null;
  status: MatchReportStatus;
  payloadJson: string | null;
  createdAt: string;
  sentAt: string | null;
  attempts: number;
  lastError: string | null;
}

export type LeagueRole = 'top' | 'jungle' | 'mid' | 'adc' | 'support';

export interface StreakInfo {
  kind: 'win' | 'loss';
  count: number;
}

export interface MatchPerformance {
  matchId: string;
  queueId: number;
  championId: number;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  teamKills: number;
  damageToChampions: number;
  teamDamage: number;
  visionScore: number;
  cs: number;
  role: string | null;
  gameDurationSeconds: number;
  gameCreation: number;
  gameVersion: string;
}

export interface MatchReportPayload extends MatchPerformance {
  puuid: string;
  riotId: string;
  streak: StreakInfo | null;
}

export type RankChangeKind =
  | 'promoted'
  | 'demoted'
  | 'demoted_division'
  | 'demoted_tier'
  | 'lp_loss'
  | 'placed'
  | 'unranked';

export interface RankChange {
  kind: RankChangeKind;
  queueType: RankedQueueType;
}
