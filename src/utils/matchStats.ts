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
  const participante = match.info.participants.find((candidato) => candidato.puuid === puuid);
  if (!participante) return null;

  const teamParticipants = match.info.participants.filter(
    (candidato) => candidato.teamId === participante.teamId,
  );
  const teamKills = teamParticipants.reduce((total, player) => total + player.kills, 0);
  const teamDamage = teamParticipants.reduce(
    (total, player) => total + player.totalDamageDealtToChampions,
    0,
  );
  const rawRole = (participante.teamPosition || participante.individualPosition || '').toUpperCase();
  const role = rawRole.length > 0 && rawRole !== 'INVALID' ? rawRole : null;

  return {
    matchId: match.metadata.matchId,
    queueId: match.info.queueId,
    championId: participante.championId,
    win: participante.win === true,
    kills: participante.kills,
    deaths: participante.deaths,
    assists: participante.assists,
    teamKills,
    damageToChampions: participante.totalDamageDealtToChampions,
    teamDamage,
    visionScore: participante.visionScore,
    cs: (participante.totalMinionsKilled ?? 0) + (participante.neutralMinionsKilled ?? 0),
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
