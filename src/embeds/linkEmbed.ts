import { EmbedBuilder } from 'discord.js';
import { COLORS, RANKED_QUEUES } from '../config/constants.js';
import type { LinkResult } from '../services/accountService.js';
import type { DdragonService } from '../services/ddragonService.js';
import { formatSeasonRecord, formatRankLabel } from '../utils/rank.js';
import { escapeMarkdown } from '../utils/text.js';

const QUEUE_FIELD_NAMES: Record<string, string> = {
  solo: '🛡️ Solo/Dúo',
  flex: '🌈 Flex 5v5',
};

export async function buildLinkEmbed(
  result: LinkResult,
  ddragon: DdragonService,
): Promise<EmbedBuilder> {
  const version = await ddragon.getVersion();
  const iconUrl = ddragon.getProfileIconUrl(result.summoner.profileIconId, version);
  const riotId = `${escapeMarkdown(result.user.gameName)}#${escapeMarkdown(result.user.tagLine)}`;

  const embed = new EmbedBuilder()
    .setColor(COLORS.win)
    .setAuthor({
      name: `${result.user.gameName}#${result.user.tagLine}`,
      iconURL: iconUrl,
    })
    .setTitle(
      result.updatedExisting
        ? '♻️ Cuenta de Riot actualizada'
        : '✅ Cuenta de Riot vinculada',
    )
    .setThumbnail(iconUrl)
    .setDescription(
      `**${riotId}**\nNivel de invocador: **${result.summoner.summonerLevel}**`,
    );

  for (const queue of RANKED_QUEUES) {
    const rank = result.ranks[queue.key];
    const value = rank.tier
      ? `**${formatRankLabel(rank)}** · ${rank.leaguePoints} LP\n${formatSeasonRecord(rank)}`
      : 'Sin clasificar\nAún sin partidas clasificatorias esta temporada.';
    embed.addFields({
      name: QUEUE_FIELD_NAMES[queue.key] ?? queue.label,
      value,
      inline: true,
    });
  }

  embed.addFields({
    name: '📜 Historial',
    value: result.historyReady
      ? 'Las partidas anteriores quedaron como línea base. Solo se notificarán las nuevas partidas clasificatorias.'
      : 'El historial se inicializará como línea base en el próximo ciclo. No se notificarán partidas antiguas.',
    inline: false,
  });
  embed
    .setFooter({ text: `Riot API · Data Dragon ${version}` })
    .setTimestamp(new Date());

  return embed;
}
