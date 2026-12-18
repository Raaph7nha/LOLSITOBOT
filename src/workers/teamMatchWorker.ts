import { EmbedBuilder } from 'discord.js';
import { COLORS, ROLE_KEYS, ROLE_LABELS } from '../config/constants.js';
import type { TeamLobby } from '../services/teamLobbyService.js';
import type { BotContext } from '../types/bot.js';
import type { LinkedUser } from '../types/app.js';
import type { ActiveGame, RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import { formatRankLabel, rankOrdinal } from '../utils/rank.js';

/** Intervalo por defecto de revisión de lobbies (45–60 s según el spec). */
export const DEFAULT_TEAM_POLL_INTERVAL_MS = 50_000;

/**
 * Worker que revisa los lobbies activos de `/buscar-team`. Cuando detecta que el
 * team entró a una partida (≥ 2 integrantes en el mismo gameId), publica un anuncio
 * con menciones + scouting de los 5 enemigos en el canal de texto del lobby.
 */
export class TeamMatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly options: { context: BotContext; intervalMs: number }) {}

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
    this.timer.unref?.();
    logger.info('Worker de teams (scouting) iniciado', { intervalMs: this.options.intervalMs });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const lobbies = this.options.context.teamLobbies.list();
      for (const lobby of lobbies) {
        if (lobby.notifiedMatchId) continue;
        try {
          await this.checkLobby(lobby);
        } catch (error) {
          logger.error('Falló el chequeo de partida de un lobby', {
            textChannelId: lobby.textChannelId,
            error,
          });
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async checkLobby(lobby: TeamLobby): Promise<void> {
    const context = this.options.context;

    // Miembros del team (cupos ocupados) que están vinculados (tienen puuid).
    const memberIds = ROLE_KEYS.map((role) => lobby.roles[role]).filter(
      (id): id is string => id !== null,
    );
    if (memberIds.length < 2) return;

    const linkedResults = await Promise.all(
      memberIds.map((id) => context.accounts.findLinkedUser(id)),
    );
    const linkedByDiscordId = new Map<string, LinkedUser>();
    memberIds.forEach((id, index) => {
      const user = linkedResults[index];
      if (user) linkedByDiscordId.set(id, user);
    });
    const lobbyPuuids = new Set([...linkedByDiscordId.values()].map((u) => u.puuid));
    if (lobbyPuuids.size < 2) return; // requerimos al menos 2 miembros vinculados

    // Busca una partida activa con al menos 2 integrantes del mismo lobby.
    let found: ActiveGame | null = null;
    for (const puuid of lobbyPuuids) {
      const active = await context.riot.getActiveGame(puuid);
      if (!active) continue;
      const inGame = active.participants.filter((p) => lobbyPuuids.has(p.puuid)).length;
      if (inGame >= 2) {
        found = active;
        break;
      }
    }
    if (!found) return;

    const game = found; // alias const para usarlo sin problemas de narrowing en closures
    lobby.notifiedMatchId = String(game.gameId);

    const lobbyParticipants = game.participants.filter((p) => lobbyPuuids.has(p.puuid));
    const allyTeamId = lobbyParticipants[0]?.teamId ?? -1;
    const enemies = game.participants.filter((p) => p.teamId !== allyTeamId);

    // Rangos de los miembros vinculados del lobby (promedio + campo "Tu Team").
    const linkedMembers = [...linkedByDiscordId.values()];
    const rankResults = await Promise.all(
      linkedMembers.map((u) => context.riot.getRankSet(u.puuid).catch(() => null)),
    );
    const rankByPuuid = new Map<string, RankSnapshot>();
    linkedMembers.forEach((u, index) => {
      const rs = rankResults[index];
      if (rs) rankByPuuid.set(u.puuid, rs.solo.tier ? rs.solo : rs.flex);
    });

    const ordinals = [...rankByPuuid.values()]
      .map((r) => rankOrdinal(r))
      .filter((o): o is number => o !== null);
    const lobbyAvgOrdinal =
      ordinals.length > 0 ? ordinals.reduce((a, b) => a + b, 0) / ordinals.length : null;

    const scoutedEnemies = await context.scouting.scoutEnemies(enemies, lobbyAvgOrdinal);
    const catalog = await context.ddragon.getChampionCatalog();

    // Campo «Tu Team»: rol, mención, campeón (si está en la partida) y rango SoloQ.
    const teamLines = ROLE_KEYS.map((role) => {
      const userId = lobby.roles[role];
      if (!userId) return `**${ROLE_LABELS[role]}:** *Vacante*`;
      const linked = linkedByDiscordId.get(userId);
      const participant = linked
        ? game.participants.find((p) => p.puuid === linked.puuid)
        : undefined;
      const champion = participant ? catalog.byKey.get(participant.championId) : undefined;
      const rank = linked ? rankByPuuid.get(linked.puuid) : undefined;
      const champText = champion?.name ?? '—';
      const rankText = rank ? formatRankLabel(rank) : '—';
      return `**${ROLE_LABELS[role]}:** <@${userId}> · ${champText} · ${rankText}`;
    });

    // Campo «Equipo Enemigo»: campeón — Riot ID + rango + alerta de peligro.
    const enemyLines = scoutedEnemies.map((enemy) => {
      const mark = enemy.danger ? '⚠️ ' : '';
      return `${mark}**${enemy.championName}** — \`${enemy.riotId}\`\n${enemy.rankLabel}`;
    });

    const embed = new EmbedBuilder()
      .setColor(COLORS.purple)
      .setTitle(`⚔️ Scouting en Vivo — ${lobby.queue}`)
      .addFields(
        { name: '🟦 Tu Team', value: teamLines.join('\n') || '—', inline: false },
        {
          name: '🟥 Equipo Enemigo (Análisis)',
          value: enemyLines.join('\n\n') || '—',
          inline: false,
        },
      )
      .setFooter({ text: 'Datos en tiempo real vía Riot API · ¡Suerte en la Grieta!' })
      .setTimestamp(new Date());

    const mentions = memberIds.map((id) => `<@${id}>`).join(' ');
    const content = `🚀 **¡Partida iniciada!** ${mentions}`;

    const channel = await context.client.channels.fetch(lobby.textChannelId);
    if (channel && channel.isSendable()) {
      await channel.send({ content, embeds: [embed], allowedMentions: { users: memberIds } });
      logger.info('Anuncio de scouting enviado', {
        textChannelId: lobby.textChannelId,
        matchId: lobby.notifiedMatchId,
      });
    }
  }
}
