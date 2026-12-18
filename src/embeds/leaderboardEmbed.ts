import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { LeaderboardEntry } from '../services/leaderboardService.js';
import { formatWinRate } from '../utils/format.js';
import { formatRankLabel } from '../utils/rank.js';

const DESCRIPTION_BUDGET = 3_850;
const POSITION_EMOJIS = ['🥇', '🥈', '🥉'] as const;

export function buildLeaderboardEmbed(entries: LeaderboardEntry[]): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(COLORS.gold)
    .setTitle('🏆 Clasificación interna · Solo/Dúo')
    .setFooter({
      text: 'Orden: división y LP de Solo/Dúo · WR de temporada',
    })
    .setTimestamp(new Date());

  if (entries.length === 0) {
    embed.setDescription(
      'Todavía no hay nadie vinculado. Usa `/vincular Nombre#TAG` para abrir la tabla.',
    );
    return embed;
  }

  const lines: string[] = [];
  let used = 0;
  for (const [index, entry] of entries.entries()) {
    const { user, solo, stale } = entry;
    const rankText = solo.tier
      ? `${formatRankLabel(solo)} · ${solo.leaguePoints} LP · ${formatWinRate(solo.wins, solo.losses)} WR`
      : 'Sin clasificar';
    const prefix = POSITION_EMOJIS[index] ?? `**#${index + 1}**`;
    const staleText = stale ? ' *(datos guardados)*' : '';
    const line = `${prefix} · <@${user.discordId}> — ${rankText}${staleText}`;

    if (used + line.length + 1 > DESCRIPTION_BUDGET) break;
    lines.push(line);
    used += line.length + 1;
  }

  const remaining = entries.length - lines.length;
  let description = lines.join('\n');
  if (remaining > 0) {
    description += `\n… y ${remaining} más (la tabla supera el límite de Discord).`;
  }
  embed.setDescription(description);
  return embed;
}
