import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { COLORS, ROLE_KEYS, ROLE_LABELS } from '../config/constants.js';
import type { TeamLobby, TeamRole } from '../services/teamLobbyService.js';

const ROLE_EMOJI: Record<TeamRole, string> = {
  top: '⚔️',
  jungle: '🌲',
  mid: '🔮',
  adc: '🏹',
  support: '🛡️',
};

export interface TeamLobbyView {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

/** Construye el embed de cupos + los botones (5 roles, salir y cerrar) de un lobby. */
export function buildTeamLobbyView(lobby: TeamLobby): TeamLobbyView {
  const roleLines = ROLE_KEYS.map((role) => {
    const userId = lobby.roles[role];
    const status = userId ? `<@${userId}>` : '*Vacante*';
    return `${ROLE_EMOJI[role]} **${ROLE_LABELS[role]}:** ${status}`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(`🎮 Team de ${lobby.creatorName}`)
    .setDescription(
      [
        `**Cola:** ${lobby.queue}`,
        '',
        'Elige tu rol con los botones de abajo. En cuanto el team entre a una partida,',
        'publicaré automáticamente el **scouting de los 5 enemigos** aquí mismo.',
        '',
        ...roleLines,
      ].join('\n'),
    )
    .setFooter({ text: 'El canal de voz temporal se cierra solo cuando se queda sin miembros.' })
    .setTimestamp(new Date());

  const roleRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    ROLE_KEYS.map((role) => {
      const occupied = lobby.roles[role] !== null;
      return new ButtonBuilder()
        .setCustomId(`team_${role}`)
        .setLabel(`${ROLE_EMOJI[role]} ${ROLE_LABELS[role]}`)
        .setStyle(occupied ? ButtonStyle.Secondary : ButtonStyle.Primary)
        .setDisabled(occupied);
    }),
  );

  const actionRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('team_leave')
      .setLabel('Salir del team')
      .setEmoji('🚪')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      // El channelId del canal de voz viaja en el customId: permite cerrar la
      // sala aunque el registro del team ya no exista (p. ej. tras un reinicio
      // de Render), en vez de dejar el canal huérfano.
      .setCustomId(`team_close:${lobby.voiceChannelId}`)
      .setLabel('Cerrar sala')
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Danger),
  );

  return { embeds: [embed], components: [roleRow, actionRow] };
}
