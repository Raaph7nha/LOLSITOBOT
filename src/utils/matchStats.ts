import { MIN_RANKED_GAME_SECONDS, RANKED_QUEUE_IDS } from '../config/constants.js';
import type {
  LinkedUser,
  MatchPerformance,
  MatchReportPayload,
  StreakInfo,
} from '../types/app.js';
import type { MatchDetails } from '../types/riot.js';

/** Match-V5 devuelve segundos en partidas recientes; algunas partidas antiguas usan ms. */
export function normalizeGameDuration(rawDuration: number): number {
  const seconds = rawDuration > 100_000 ? rawDuration / 1_000 : rawDuration;
  return Math.max(0, Math.round(seconds));
}

export function extractMatchPerformance(
  match: MatchDetails,
  puuid: string,
): MatchPerformance | null {
  const participant = match.info.participants.find((candidate) => candidate.puuid === puuid);
  if (!participant) return null;

  const teamParticipants = match.info.participants.filter(
    (candidate) => candidate.teamId === participant.teamId,
  );
  const teamKills = teamParticipants.reduce((total, player) => total + player.kills, 0);
  const teamDamage = teamParticipants.reduce(
    (total, player) => total + player.totalDamageDealtToChampions,
    0,
  );
  const rawRole = (participant.teamPosition || participant.individualPosition || '').toUpperCase();
  const role = rawRole.length > 0 && rawRole !== 'INVALID' ? rawRole : null;

  return {
    matchId: match.metadata.matchId,
    queueId: match.info.queueId,
    championId: participant.championId,
    win: participant.win === true,
    kills: participant.kills,
    deaths: participant.deaths,
    assists: participant.assists,
    teamKills,
    damageToChampions: participant.totalDamageDealtToChampions,
    teamDamage,
    visionScore: participant.visionScore,
    cs: (participant.totalMinionsKilled ?? 0) + (participant.neutralMinionsKilled ?? 0),
    role,
    gameDurationSeconds: normalizeGameDuration(match.info.gameDuration),
    gameCreation: match.info.gameCreation,
    gameVersion: match.info.gameVersion,
  };
}

export function isReportablePerformance(performance: MatchPerformance): boolean {
  return (
    RANKED_QUEUE_IDS.includes(performance.queueId) &&
    performance.gameDurationSeconds >= MIN_RANKED_GAME_SECONDS
  );
}

export function buildMatchReportPayload(
  user: Pick<LinkedUser, 'puuid' | 'gameName' | 'tagLine'>,
  performance: MatchPerformance,
  streak: StreakInfo | null,
): MatchReportPayload {
  return {
    ...performance,
    puuid: user.puuid,
    riotId: `${user.gameName}#${user.tagLine}`,
    streak,
  };
}

export function parseMatchReportPayload(payloadJson: string | null): MatchReportPayload {
  if (!payloadJson) throw new Error('El reporte pendiente no tiene payload.');
  const parsed: unknown = JSON.parse(payloadJson);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('El payload del reporte no es un objeto.');
  }
  const payload = parsed as Partial<MatchReportPayload>;
  if (
    typeof payload.matchId !== 'string' ||
    typeof payload.puuid !== 'string' ||
    typeof payload.queueId !== 'number' ||
    typeof payload.championId !== 'number' ||
    typeof payload.kills !== 'number' ||
    typeof payload.deaths !== 'number' ||
    typeof payload.assists !== 'number' ||
    typeof payload.teamKills !== 'number' ||
    typeof payload.damageToChampions !== 'number' ||
    typeof payload.teamDamage !== 'number' ||
    typeof payload.visionScore !== 'number' ||
    typeof payload.cs !== 'number' ||
    typeof payload.gameDurationSeconds !== 'number' ||
    typeof payload.gameCreation !== 'number'
  ) {
    throw new Error('El payload del reporte está incompleto o corrupto.');
  }
  return payload as MatchReportPayload;
}
