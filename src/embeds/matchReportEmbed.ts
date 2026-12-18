import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { DdragonService } from '../services/ddragonService.js';
import type { MatchReportPayload, StreakInfo } from '../types/app.js';
import {
  calculateCsPerMinute,
  formatDuration,
  formatNumber,
  formatPercent,
  queueLabel,
} from '../utils/format.js';
import { getFlameMessage, getStreakAlert } from '../utils/flame.js';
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

  const embed = new EmbedBuilder()
    .setColor(payload.win ? COLORS.win : COLORS.loss)
    .setAuthor({
      name: escapeMarkdown(payload.riotId),
      iconURL: champion?.iconUrl ?? undefined,
    })
    .setTitle(`${resultEmoji} ${resultText} · ${queueLabel(payload.queueId)}`)
    .setDescription(`**${flame.title}**\n${flame.text}`)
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
