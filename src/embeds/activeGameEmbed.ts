import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { ActiveGameView } from '../services/activeGameService.js';
import type { DdragonService } from '../services/ddragonService.js';
import type { LinkedUser } from '../types/app.js';
import { formatDuration, queueLabel } from '../utils/format.js';
import { formatRank } from '../utils/rank.js';
import { escapeMarkdown } from '../utils/text.js';

export async function buildActiveGameEmbed(
  view: ActiveGameView,
  ddragon: DdragonService,
): Promise<EmbedBuilder> {
  const [version, catalog] = await Promise.all([
    ddragon.getVersion(),
    ddragon.getChampionCatalog(),
  ]);
  const { user, game } = view;
  const targetParticipant = game.participants.find(
    (participant) => participant.puuid === user.puuid,
  );
  const targetChampion = targetParticipant
    ? catalog.byKey.get(targetParticipant.championId)
    : undefined;
  const elapsedSeconds =
    game.gameLength ??
    Math.max(0, Math.floor((Date.now() - game.gameStartTime) / 1_000));

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle('🎮 Partida activa')
    .setDescription(
      [
        `**${escapeMarkdown(user.gameName)}#${escapeMarkdown(user.tagLine)}** está en partida.`,
        `**Cola:** ${queueLabel(game.gameQueueConfigId, game.gameMode)}`,
        `**Tiempo en partida:** ${formatDuration(elapsedSeconds)}`,
      ].join('\n'),
    )
    .setThumbnail(targetChampion?.iconUrl ?? null);

  const teamIds = [...new Set(game.participants.map((participant) => participant.teamId))].sort(
    (left, right) => left - right,
  );

  for (const teamId of teamIds) {
    const label =
      teamId === 100 ? '🔵 Equipo azul' : teamId === 200 ? '🔴 Equipo rojo' : `Equipo ${teamId}`;
    const lines = game.participants
      .filter((participant) => participant.teamId === teamId)
      .map((participant) => {
        const champion = catalog.byKey.get(participant.championId);
        const championText = champion
          ? `[${escapeMarkdown(champion.name)}](${champion.iconUrl})`
          : `Campeón #${participant.championId}`;
        const playerName = escapeMarkdown(
          view.displayNames[participant.puuid] ?? 'Invocador oculto',
        );
        const snapshot = view.soloRanks[participant.puuid];
        const rankText = snapshot ? formatRank(snapshot) : 'Rango no disponible';
        return `${championText} — ${playerName} · ${rankText}`;
      });
    embed.addFields({
      name: label,
      value: lines.length > 0 ? lines.join('\n') : 'Sin jugadores',
      inline: false,
    });
  }

  embed
    .setFooter({ text: `Spectator-V5 · Rangos Solo/Dúo · Data Dragon ${version}` })
    .setTimestamp(new Date());

  return embed;
}

export function buildIdleGameEmbed(user: LinkedUser): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.neutral)
    .setTitle('😴 Sin partida activa')
    .setDescription(
      `**${escapeMarkdown(user.gameName)}#${escapeMarkdown(user.tagLine)}** no está jugando una partida en este momento. O está offline, o tiene una vida fuera de la Grieta.`,
    )
    .setTimestamp(new Date());
}
