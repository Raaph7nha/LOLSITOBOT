import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { LinkedUser, LeagueRole, RankChange } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { formatRank, formatRankLabel } from '../utils/rank.js';

export interface RankChangeEmbedParams {
  user: LinkedUser;
  queueLabel: string;
  before: RankSnapshot;
  after: RankSnapshot;
  change: RankChange;
}

export function buildRankChangeEmbed(params: RankChangeEmbedParams): EmbedBuilder {
  const { user, queueLabel, before, after, change } = params;
  const beforeText = formatRank(before);
  const afterText = formatRank(after);

  let title: string;
  let description: string;
  let color: number;
  let emoji: string;

  switch (change.kind) {
    case 'promoted':
      title = '¡Ascenso de división!';
      emoji = '📈';
      color = COLORS.win;
      description = `De **${beforeText}** a **${afterText}**. Subiste de división: ve a presumir al chat antes de que Riot te devuelva a la realidad.`;
      break;
    case 'demoted':
      title = 'Descenso de división';
      emoji = '📉';
      color = COLORS.loss;
      description = `De **${beforeText}** a **${afterText}**. Un pésame sincero para tus LP y para quienes te tocaron de compañeros.`;
      break;
    case 'placed':
      title = 'Primer rango de la temporada';
      emoji = '🎉';
      color = COLORS.gold;
      description = `Riot por fin te dio un lugar: **${afterText}**. Ya puedes decir que eres ${formatRankLabel(after)} sin que sea completamente mentira.`;
      break;
    case 'unranked':
      title = 'Te quedaste sin rango';
      emoji = '💀';
      color = COLORS.neutral;
      description = `Te quedaste sin rango en ${queueLabel}. Respira: es solo una temporada... hasta que vuelvas a perder otra.`;
      break;
  }

  return new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: `${user.gameName}#${user.tagLine}` })
    .setTitle(`${emoji} ${title}`)
    .setDescription(description)
    .addFields(
      { name: 'Antes', value: beforeText, inline: true },
      { name: 'Ahora', value: afterText, inline: true },
    )
    .setFooter({ text: `League-V4 · ${queueLabel}` })
    .setTimestamp(new Date());
}
