import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { DdragonService } from '../services/ddragonService.js';
import type { ProfileData } from '../services/profileService.js';
import {
  formatDuration,
  formatNumber,
  formatWinRate,
  queueLabel,
} from '../utils/format.js';
import { formatRankLabel, formatSeasonRecord, tierColor } from '../utils/rank.js';
import { escapeMarkdown } from '../utils/text.js';

const MEDALS = ['🥇', '🥈', '🥉'] as const;

export async function buildProfileEmbed(
  profile: ProfileData,
  ddragon: DdragonService,
): Promise<EmbedBuilder> {
  const [version, catalog] = await Promise.all([
    ddragon.getVersion(),
    ddragon.getChampionCatalog(),
  ]);
  const iconUrl = ddragon.getProfileIconUrl(profile.summoner.profileIconId, version);
  const displayRiotId = `${escapeMarkdown(profile.user.gameName)}#${escapeMarkdown(profile.user.tagLine)}`;

  const embed = new EmbedBuilder()
    .setColor(tierColor(profile.ranks.solo.tier))
    .setAuthor({
      name: `${profile.user.gameName}#${profile.user.tagLine}`,
      iconURL: iconUrl,
    })
    .setTitle('Perfil de invocador')
    .setThumbnail(iconUrl)
    .setDescription(`Nivel de invocador: **${profile.summoner.summonerLevel}**`);

  for (const [label, rank] of [
    ['🛡️ Solo/Dúo', profile.ranks.solo],
    ['🌈 Flex 5v5', profile.ranks.flex],
  ] as const) {
    const value = rank.tier
      ? `**${formatRankLabel(rank)}** · ${rank.leaguePoints} LP\n${formatSeasonRecord(rank)}`
      : 'Sin clasificar\nSin partidas clasificatorias esta temporada.';
    embed.addFields({ name: label, value, inline: true });
  }

  let masteryValue = 'Todavía no hay datos de maestría para esta cuenta.';
  if (profile.masteries === null) {
    masteryValue = 'No se pudo consultar la maestría ahora mismo.';
  } else if (profile.masteries.length > 0) {
    masteryValue = profile.masteries
      .map((mastery, index) => {
        const champion = catalog.byKey.get(mastery.championId);
        const championName = escapeMarkdown(
          champion?.name ?? `Campeón #${mastery.championId}`,
        );
        const linkedName = champion?.iconUrl
          ? `[${championName}](${champion.iconUrl})`
          : championName;
        return `${MEDALS[index] ?? '•'} ${linkedName} — **${formatNumber(mastery.championPoints)}** pts · Nv. ${mastery.championLevel}`;
      })
      .join('\n');
  }
  embed.addFields({ name: '🏆 Top 3 · maestría', value: masteryValue, inline: false });

  let liveValue: string;
  if (profile.liveStatusUnavailable) {
    liveValue = 'No se pudo comprobar el estado de partida (Riot no respondió).';
  } else if (profile.activeGame) {
    const ownParticipant = profile.activeGame.participants.find(
      (participant) => participant.puuid === profile.user.puuid,
    );
    const ownChampion = ownParticipant ? catalog.byKey.get(ownParticipant.championId) : undefined;
    const championText = ownChampion
      ? `[${escapeMarkdown(ownChampion.name)}](${ownChampion.iconUrl})`
      : 'Campeón desconocido';
    const elapsedSeconds =
      profile.activeGame.gameLength ??
      Math.max(0, Math.floor((Date.now() - profile.activeGame.gameStartTime) / 1_000));

    liveValue = [
      `**Campeón:** ${championText}`,
      `**Cola:** ${queueLabel(profile.activeGame.gameQueueConfigId, profile.activeGame.gameMode)}`,
      `**Tiempo de partida:** ${formatDuration(elapsedSeconds)}`,
    ].join('\n');
  } else {
    liveValue = `${displayRiotId} no está en partida en este momento.`;
  }
  embed.addFields({ name: '🔴 Estado actual', value: liveValue, inline: false });

  embed
    .setFooter({ text: `Riot API · Data Dragon ${version} · ${formatWinRate(profile.ranks.solo.wins, profile.ranks.solo.losses)} WR Solo/Dúo` })
    .setTimestamp(new Date());

  return embed;
}
