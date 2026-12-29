import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { DdragonService } from '../services/ddragonService.js';
import type { MatchReportPayload, StreakInfo } from '../types/app.js';
import {
  calculateCsPerMinute,
  calculateKda,
  formatDecimal,
  formatDuration,
  formatNumber,
  formatPercent,
  queueLabel,
} from '../utils/format.js';
import { getFlameMessage, getScapegoatLine, getStreakAlert } from '../utils/flame.js';
import { escapeMarkdown, hashSeed } from '../utils/text.js';

/** Embed principal con el resumen estadístico y el comentario sarcástico del flameador. */
export async function buildMatchReportEmbed(
  payload: MatchReportPayload,
  ddragon: DdragonService,
): Promise<EmbedBuilder> {
  const [version, catalog] = await Promise.all([
    ddragon.getVersion(),
    ddragon.getChampionCatalog(),
  ]);
  const champion = catalog.byKey.get(payload.championId);
  const flame = getFlameMessage(
    {
      win: payload.win,
      kills: payload.kills,
      deaths: payload.deaths,
      assists: payload.assists,
      damageToChampions: payload.damageToChampions,
      teamDamage: payload.teamDamage,
      teamKills: payload.teamKills,
      durationSeconds: payload.gameDurationSeconds,
      role: payload.role,
    },
    hashSeed(`${payload.matchId}:${payload.puuid}`),
  );

  const damageShare =
    payload.teamDamage > 0 ? payload.damageToChampions / payload.teamDamage : 0;
  const csPerMinute = calculateCsPerMinute(payload.cs, payload.gameDurationSeconds);
  const resultEmoji = payload.win ? '🏆' : '💀';
  const resultText = payload.win ? 'Victoria' : 'Derrota';

  // Aclaración cuando la partida corresponde a la cuenta LoL SECUNDARIA del
  // miembro (payload.cuentaSecundaria; ausente = cuenta Principal,
  // retrocompatible con reportes históricos).
  const descripcion =
    payload.cuentaSecundaria === true
      ? `**${flame.title}**\n${flame.text}\n♻️ Reporte de tu cuenta LoL **secundaria** (${escapeMarkdown(payload.riotId)}).`
      : `**${flame.title}**\n${flame.text}`;

  const embed = new EmbedBuilder()
    .setColor(payload.win ? COLORS.win : COLORS.loss)
    .setAuthor({
      name: escapeMarkdown(payload.riotId),
      iconURL: champion?.iconUrl ?? undefined,
    })
    .setTitle(`${resultEmoji} ${resultText} · ${queueLabel(payload.queueId)}`)
    .setDescription(descripcion)
    .setThumbnail(champion?.iconUrl ?? null)
    .addFields(
      {
        name: 'K/D/A',
        value: `${payload.kills} / ${payload.deaths} / ${payload.assists}`,
        inline: true,
      },
      {
        name: 'Daño a campeones',
        value: `${formatNumber(payload.damageToChampions)}\n${formatPercent(damageShare)} del equipo`,
        inline: true,
      },
      { name: 'Visión', value: formatNumber(payload.visionScore), inline: true },
      {
        name: 'CS/min',
        value: csPerMinute.toFixed(1).replace('.', ','),
        inline: true,
      },
      { name: 'Duración', value: formatDuration(payload.gameDurationSeconds), inline: true },
      {
        name: 'Campeón',
        value: champion ? escapeMarkdown(champion.name) : `ID ${payload.championId}`,
        inline: true,
      },
    )
    .setFooter({ text: `Match-V5 · Data Dragon ${version}` })
    .setTimestamp(new Date());

  return embed;
}

/** Embed opcional para rachas de 3+ victorias o derrotas. */
export function buildStreakEmbed(
  payload: MatchReportPayload,
  streak: StreakInfo | null,
): EmbedBuilder | null {
  const alert = getStreakAlert(streak);
  if (!alert) return null;

  const isLoss = alert.kind === 'loss';
  return new EmbedBuilder()
    .setColor(isLoss ? COLORS.tilt : COLORS.gold)
    .setTitle(isLoss ? '🔥 Modo tilt activado' : '🔥 Racha en llamas')
    .setDescription(alert.text)
    .setFooter({ text: `Racha actual de ${payload.riotId}` })
    .setTimestamp(new Date());
}

interface GroupPlayer {
  payload: MatchReportPayload;
  championName: string;
  kda: number;
  damageShare: number;
  csPerMin: number;
  score: number;
}

/**
 * Embed Grupal para partidas en las que participaron 2+ usuarios vinculados:
 * un field por jugador + premios (MVP y «Ancla del grupo») al final.
 */
export async function buildGroupMatchReportEmbed(
  payloads: MatchReportPayload[],
  ddragon: DdragonService,
): Promise<EmbedBuilder> {
  const [version, catalog] = await Promise.all([
    ddragon.getVersion(),
    ddragon.getChampionCatalog(),
  ]);

  const win = payloads[0]?.win ?? false;
  const queueId = payloads[0]?.queueId;
  const duration = payloads[0]?.gameDurationSeconds ?? 0;

  const players: GroupPlayer[] = payloads.map((p) => {
    const champion = catalog.byKey.get(p.championId);
    const kda = calculateKda(p.kills, p.assists, p.deaths);
    const damageShare = p.teamDamage > 0 ? p.damageToChampions / p.teamDamage : 0;
    const csPerMin = calculateCsPerMinute(p.cs, duration);
    // Puntuación combinada: KDA + % de daño (ponderado) + visión.
    const score = kda + damageShare * 10 + p.visionScore * 0.25;
    return {
      payload: p,
      championName: champion?.name ?? `Campeón #${p.championId}`,
      kda,
      damageShare,
      csPerMin,
      score,
    };
  });

  const first = players[0];
  if (!first) {
    // No debería ocurrir (el grupo tiene ≥ 2), pero evitamos un crash.
    return new EmbedBuilder().setTitle('🏆 Partida en equipo').setColor(COLORS.neutral);
  }

  const mvp = players.reduce((best, p) => (p.score > best.score ? p : best), first);
  const scapegoat = players.reduce(
    (worst, p) =>
      p.payload.deaths > worst.payload.deaths ||
      (p.payload.deaths === worst.payload.deaths && p.score < worst.score)
        ? p
        : worst,
    first,
  );

  const fields = players.map((p) => {
    const markers: string[] = [];
    if (p === mvp) markers.push('🌟 MVP');
    if (p === scapegoat && p !== mvp) markers.push('🪦 Ancla');
    // Aclaración de cuenta LoL secundaria (retrocompatible: ausente = Principal).
    if (p.payload.cuentaSecundaria === true) markers.push('♻️ Secundaria');
    const name = `${escapeMarkdown(p.championName)} · ${escapeMarkdown(p.payload.riotId)}${
      markers.length > 0 ? ` — ${markers.join(' · ')}` : ''
    }`;
    const value = [
      `KDA \`${p.payload.kills}/${p.payload.deaths}/${p.payload.assists}\` (${formatDecimal(p.kda)})`,
      `Daño ${formatPercent(p.damageShare)} · CS/min ${p.csPerMin
        .toFixed(1)
        .replace('.', ',')} · Visión ${p.payload.visionScore}`,
    ].join('\n');
    return { name, value, inline: false };
  });

  const mvpLine = `🌟 **MVP del grupo:** ${escapeMarkdown(mvp.payload.riotId)} (${formatDecimal(mvp.score)} pts)`;
  const scapegoatLine = `🪦 **Ancla del grupo:** ${escapeMarkdown(scapegoat.payload.riotId)}. ${getScapegoatLine({
    deaths: scapegoat.payload.deaths,
    kills: scapegoat.payload.kills,
    assists: scapegoat.payload.assists,
    kda: scapegoat.kda,
    damageShare: scapegoat.damageShare,
    win,
  })}`;

  const cola = queueLabel(queueId);
  const title = win ? `🏆 Victoria en Equipo · ${cola}` : `💀 Derrota en Equipo · ${cola}`;

  return new EmbedBuilder()
    .setColor(win ? COLORS.win : COLORS.loss)
    .setTitle(title)
    .setDescription(
      `Duración: \`${formatDuration(duration)}\` · ${players.length} jugadores vinculados en el equipo`,
    )
    .addFields(...fields, {
      name: '🏆 Premios del grupo',
      value: `${mvpLine}\n${scapegoatLine}`,
      inline: false,
    })
    .setFooter({ text: `Match-V5 · Data Dragon ${version}` })
    .setTimestamp(new Date());
}
