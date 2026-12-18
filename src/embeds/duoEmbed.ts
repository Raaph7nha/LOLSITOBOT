import { EmbedBuilder } from 'discord.js';
import type { DuoResult } from '../services/duoService.js';
import { getDuoVerdict } from '../utils/duo.js';
import { formatDecimal, formatPercent, formatWinRate } from '../utils/format.js';
import { escapeMarkdown } from '../utils/text.js';

export function buildDuoEmbed(result: DuoResult): EmbedBuilder {
  const { first, second, stats } = result;
  const verdict = getDuoVerdict(stats);
  const firstName = `${escapeMarkdown(first.gameName)}#${escapeMarkdown(first.tagLine)}`;
  const secondName = `${escapeMarkdown(second.gameName)}#${escapeMarkdown(second.tagLine)}`;

  return new EmbedBuilder()
    .setColor(verdict.color)
    .setTitle('🤝 Winrate en dúo')
    .setDescription(
      `**${firstName}** (<@${first.discordId}>) + **${secondName}** (<@${second.discordId}>)\n\n**Veredicto: ${verdict.title}**\n${verdict.text}`,
    )
    .addFields(
      { name: 'Partidas juntas', value: String(stats.games), inline: true },
      {
        name: 'Victorias / derrotas',
        value: `${stats.wins} / ${stats.losses}`,
        inline: true,
      },
      {
        name: 'Winrate',
        value: stats.winRate === null ? '—' : formatPercent(stats.winRate),
        inline: true,
      },
      {
        name: 'KDA combinado promedio',
        value: formatDecimal(stats.combinedKda ?? Number.NaN),
        inline: true,
      },
    )
    .setFooter({
      text: 'Últimas 20 partidas de cada uno · Solo cuentan partidas en el mismo equipo',
    })
    .setTimestamp(new Date());
}
