import { createHash } from 'node:crypto';
import { EmbedBuilder, type TextChannel } from 'discord.js';
import { COLORS, ROLE_KEYS, ROLE_LABELS } from '../config/constants.js';
import { ensureScoutingChannel } from '../services/channelSetupService.js';
import type { ScoutedEnemy } from '../services/scoutingService.js';
import type { TeamLobby } from '../services/teamLobbyService.js';
import type { BotContext } from '../types/bot.js';
import type { LinkedUser } from '../types/app.js';
import type { ActiveGame, ActiveGameParticipant, RankSnapshot } from '../types/riot.js';
import { queueLabel } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { formatRankLabel, rankOrdinal } from '../utils/rank.js';

/** Intervalo por defecto de revisión de lobbies (45–60 s según el spec). */
export const DEFAULT_TEAM_POLL_INTERVAL_MS = 50_000;

/** TTL de la caché (api_cache) de las consultas a Spectator-V5 del detector global. */
const STACK_SPECTATOR_CACHE_SECONDS = 60;

/** TTL de la cache en memoria de avisos publicados (2 h). */
const ALERT_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Snapshot de una partida activa con ≥ 2 usuarios vinculados. Lo consume
 * `/stacks` (stackService) sin hacer llamadas extra a Riot: el worker ya
 * consulta Spectator-V5 de cada vinculado (caché de 60 s) en cada tick.
 */
export interface ActiveGameStackSnapshot {
  gameId: string;
  /** Equipo aliado en la partida (p. ej. 100/200): no mezcla rivales. */
  teamId: number;
  /** Cola configurada (420 = Solo/Dúo → 2 cupos; el resto → 5). */
  gameQueueConfigId: number | null;
  gameMode: string | null;
  /** Inicio de la partida (epoch ms); se usa para los minutos transcurridos. */
  gameStartMs: number | null;
  /** Discord ids de los usuarios vinculados del MISMO equipo aliado (≥ 2). */
  linkedDiscordIds: string[];
}

/** Línea de un enemigo scouteado: campeón — Riot ID + rango (+ ⚠️ si es peligro). */
function formatEnemyLine(enemy: ScoutedEnemy): string {
  const mark = enemy.danger ? '⚠️ ' : '';
  return `${mark}**${enemy.championName}** — \`${enemy.riotId}\`\n${enemy.rankLabel}`;
}

/** Hash estable de los miembros anunciados (`members_hash` en live_scout_alerts). */
function hashMemberIds(discordIds: readonly string[]): string {
  return createHash('sha256')
    .update([...discordIds].sort().join(','))
    .digest('hex');
}

/**
 * Worker que revisa los lobbies activos de `/buscar-team`. Cuando detecta que el
 * team entró a una partida (≥ 2 integrantes en el mismo gameId), publica un anuncio
 * con menciones + scouting de los 5 enemigos en el canal de texto del lobby.
 */
export class TeamMatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  /** gameIds ya anunciados (por lobby o por detector global) para no repetir alertas. */
  private readonly announcedStackGameIds = new Set<string>();

  /**
   * Cache en memoria de avisos publicados (`guild:game:channel` → epoch ms),
   * con TTL de 2 h: defensa adicional ante errores de BD (si la consulta a
   * Neon falla, el cache evita re-publicar el mismo aviso).
   */
  private readonly publishedAlertCache = new Map<string, number>();

  /**
   * Ciclos consecutivos sin la partida activa por aviso
   * (`guild:game:channel` → conteo). Se exigen 2 para cerrar `ended_at`
   * (los parpadeos temporales de Spectator-V5 no cierran el aviso).
   */
  private readonly scoutAlertMissCounts = new Map<string, number>();

  /**
   * Último snapshot de partidas activas con ≥ 2 vinculados: se refresca en cada
   * tick de `checkGlobalStacks` y lo lee `/stacks` en memoria (sin Riot extra).
   */
  private readonly activeGameStacks = new Map<string, ActiveGameStackSnapshot>();

  /** Momento del último refresco del snapshot (detección de vivacidad en /stacks). */
  private activeGameStacksUpdatedMs = 0;

  constructor(private readonly options: { context: BotContext; intervalMs: number }) {}

  /** Snapshot actual de partidas con ≥ 2 usuarios vinculados (lo lee /stacks). */
  getActiveGameStacks(): ActiveGameStackSnapshot[] {
    return [...this.activeGameStacks.values()];
  }

  /** Epoch ms del último refresco del snapshot (0 si nunca corrió el tick). */
  getActiveGameStacksUpdatedAtMs(): number {
    return this.activeGameStacksUpdatedMs;
  }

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
      // Primero los lobbies de /buscar-team (sus gameId quedan en el set de anunciados).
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
      // Después el detector global de stacks (no requiere lobby).
      try {
        await this.checkGlobalStacks();
      } catch (error) {
        logger.error('Falló el detector global de stacks', { error });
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
      const usuario = linkedResults[index];
      if (usuario) linkedByDiscordId.set(id, usuario);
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
    const gameId = String(game.gameId);
    lobby.notifiedMatchId = gameId;
    this.announcedStackGameIds.add(gameId);

    // Enrutamiento estricto: el anuncio de scouting va EXCLUSIVAMENTE al canal
    // dedicado `scouting` (bot_channels). Sin fallback al canal del lobby ni a
    // #chat-ligoleyen: si no se puede resolver, WARN y omitir el envío.
    const scoutingChannel = await this.getScoutingChannel();
    if (!scoutingChannel) {
      logger.warn(
        'Canal de scouting no disponible; se omite el anuncio de la partida del lobby',
        { guildId: lobby.guildId, textChannelId: lobby.textChannelId },
      );
      return;
    }

    // Dedupe persistente (Neon + cache en memoria de 2 h): si ya hay aviso
    // activo para esta partida en el canal de scouting (p. ej. tras un
    // reinicio de Render con la partida en curso), no se envía un mensaje
    // duplicado.
    if (await this.isAlertPublished(lobby.guildId, gameId, scoutingChannel.id)) {
      return;
    }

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
    const enemyLines = scoutedEnemies.map(formatEnemyLine);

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

    const mensaje = await scoutingChannel.send({
      content,
      embeds: [embed],
      allowedMentions: { users: memberIds },
    });
    await this.recordAlertSent(
      lobby.guildId,
      gameId,
      scoutingChannel.id,
      mensaje.id,
      hashMemberIds(memberIds),
    );
    logger.info('Anuncio de scouting enviado', {
      scoutingChannelId: scoutingChannel.id,
      matchId: gameId,
    });
  }

  // ── Detector global de stacks (no requiere /buscar-team) ───────────────────

  /**
   * Consulta Spectator-V5 de todos los vinculados, agrupa por gameId y anuncia
   * (con scouting) las partidas en las que coinciden ≥ 2 miembros vinculados.
   */
  private async checkGlobalStacks(): Promise<void> {
    const context = this.options.context;
    const linkedUsers = await context.database.listLinkedUsers();
    if (linkedUsers.length < 2) {
      this.activeGameStacks.clear();
      this.activeGameStacksUpdatedMs = Date.now();
      return;
    }

    const userByPuuid = new Map<string, LinkedUser>();
    for (const usuario of linkedUsers) userByPuuid.set(usuario.puuid, usuario);

    // Partida activa de cada vinculado (caché en api_cache), agrupada por gameId.
    const gamesById = new Map<string, ActiveGame>();
    for (const usuario of linkedUsers) {
      try {
        const game = await this.getActiveGameCached(usuario.puuid);
        if (game && !gamesById.has(String(game.gameId))) {
          gamesById.set(String(game.gameId), game);
        }
      } catch (error) {
        logger.warn('No se pudo consultar la partida activa de un vinculado', {
          discordId: usuario.discordId,
          error,
        });
      }
    }

    // Snapshot para /stacks: partidas activas con ≥ 2 vinculados (reutiliza los
    // gamesById ya obtenidos; ninguna llamada Riot adicional). Agrupa por
    // gameId + teamId: solo aliados del mismo equipo (no mezcla rivales).
    const freshStacks = new Map<string, ActiveGameStackSnapshot>();
    for (const [gameId, game] of gamesById) {
      const linkedParticipants = game.participants.filter((p) => userByPuuid.has(p.puuid));
      if (linkedParticipants.length < 2) continue;
      const byTeam = new Map<number, LinkedUser[]>();
      for (const participant of linkedParticipants) {
        const usuario = userByPuuid.get(participant.puuid);
        if (!usuario) continue;
        const list = byTeam.get(participant.teamId);
        if (list) list.push(usuario);
        else byTeam.set(participant.teamId, [usuario]);
      }
      for (const [teamId, usuarios] of byTeam) {
        if (usuarios.length < 2) continue;
        freshStacks.set(`${gameId}:${teamId}`, {
          gameId,
          teamId,
          gameQueueConfigId: game.gameQueueConfigId ?? null,
          gameMode: game.gameMode ?? null,
          gameStartMs:
            typeof game.gameStartTime === 'number' && Number.isFinite(game.gameStartTime)
              ? game.gameStartTime
              : null,
          linkedDiscordIds: usuarios.map((u) => u.discordId),
        });
      }
    }
    this.activeGameStacks.clear();
    for (const [gameId, snapshot] of freshStacks) {
      this.activeGameStacks.set(gameId, snapshot);
    }
    this.activeGameStacksUpdatedMs = Date.now();

    const activeGameIds = new Set(gamesById.keys());

    // Candidatos a anunciar este tick (≥ 2 vinculados, aún no en el set en memoria).
    const candidatos: Array<{
      gameId: string;
      game: ActiveGame;
      linked: ActiveGameParticipant[];
    }> = [];
    for (const [gameId, game] of gamesById) {
      if (this.announcedStackGameIds.has(gameId)) continue;
      const linkedParticipants = game.participants.filter((p) => userByPuuid.has(p.puuid));
      if (linkedParticipants.length < 2) continue;
      candidatos.push({ gameId, game, linked: linkedParticipants });
    }

    if (candidatos.length > 0) {
      // Enrutamiento estricto: exclusivamente al canal dedicado `scouting`;
      // sin fallback a #chat-ligoleyen. Si no se resuelve, WARN y omitir.
      const channel = await this.getScoutingChannel();
      if (!channel) {
        logger.warn('Canal de scouting no disponible; se omiten los avisos de stack en vivo', {
          guildId: context.config.discordGuildId,
        });
      } else {
        const guildId = channel.guild.id;
        for (const candidato of candidatos) {
          try {
            // Safety net: si el gameId ya figura en match_reports, no anunciar.
            if (await context.database.existsMatchReportForGame(candidato.gameId)) continue;
            // Dedupe persistente (Neon + cache 2 h): si ya hay aviso activo para
            // esta partida en el canal, no se envía un mensaje duplicado.
            if (await this.isAlertPublished(guildId, candidato.gameId, channel.id)) {
              this.announcedStackGameIds.add(candidato.gameId);
              continue;
            }
            const messageId = await this.announceGlobalStack(
              candidato.game,
              candidato.linked,
              userByPuuid,
              channel,
            );
            const announcedIds = candidato.linked
              .map((p) => userByPuuid.get(p.puuid)?.discordId)
              .filter((id): id is string => id !== undefined);
            await this.recordAlertSent(
              guildId,
              candidato.gameId,
              channel.id,
              messageId,
              hashMemberIds(announcedIds),
            );
            this.announcedStackGameIds.add(candidato.gameId);
          } catch (error) {
            logger.error('Falló el anuncio de un stack global', {
              gameId: candidato.gameId,
              error,
            });
          }
        }
      }
    }

    // Cierre limpio: 2 ciclos consecutivos sin la partida activa.
    await this.closeEndedScoutAlerts(activeGameIds);
  }

  /** Spectator-V5 con caché en api_cache; la envolvente también cachea el «no en partida». */
  private async getActiveGameCached(puuid: string): Promise<ActiveGame | null> {
    const context = this.options.context;
    const cached = await context.cache.getOrSet<{ game: ActiveGame | null }>(
      `spectator:active:${puuid}`,
      STACK_SPECTATOR_CACHE_SECONDS,
      async () => ({ game: await context.riot.getActiveGame(puuid) }),
    );
    return cached.game;
  }

  private async announceGlobalStack(
    game: ActiveGame,
    linkedParticipants: ActiveGameParticipant[],
    userByPuuid: Map<string, LinkedUser>,
    channel: TextChannel,
  ): Promise<string | null> {
    const context = this.options.context;

    const allyTeamId = linkedParticipants[0]?.teamId ?? -1;
    const enemies = game.participants.filter((p) => p.teamId !== allyTeamId);

    // Rangos de los aliados vinculados (promedio para alertas de peligro + display).
    const rankResults = await Promise.all(
      linkedParticipants.map((p) => context.riot.getRankSet(p.puuid).catch(() => null)),
    );
    const rankByPuuid = new Map<string, RankSnapshot>();
    linkedParticipants.forEach((p, index) => {
      const rs = rankResults[index];
      if (rs) rankByPuuid.set(p.puuid, rs.solo.tier ? rs.solo : rs.flex);
    });
    const ordinals = [...rankByPuuid.values()]
      .map((r) => rankOrdinal(r))
      .filter((o): o is number => o !== null);
    const avgOrdinal =
      ordinals.length > 0 ? ordinals.reduce((a, b) => a + b, 0) / ordinals.length : null;

    const scoutedEnemies = await context.scouting.scoutEnemies(enemies, avgOrdinal);
    const catalog = await context.ddragon.getChampionCatalog();

    const allyLines = linkedParticipants.map((p) => {
      const usuario = userByPuuid.get(p.puuid);
      const champion = catalog.byKey.get(p.championId);
      const rank = rankByPuuid.get(p.puuid);
      const mention = usuario ? `<@${usuario.discordId}>` : 'Invocador';
      return `${mention} · ${champion?.name ?? '—'} · ${rank ? formatRankLabel(rank) : '—'}`;
    });
    const enemyLines = scoutedEnemies.map(formatEnemyLine);

    const embed = new EmbedBuilder()
      .setColor(COLORS.purple)
      .setTitle(`⚔️ Scouting en Vivo — ${queueLabel(game.gameQueueConfigId, game.gameMode)}`)
      .addFields(
        { name: '🟦 Aliados vinculados', value: allyLines.join('\n') || '—', inline: false },
        {
          name: '🟥 Equipo Enemigo (Análisis)',
          value: enemyLines.join('\n\n') || '—',
          inline: false,
        },
      )
      .setFooter({ text: 'Datos en tiempo real vía Riot API · ¡Suerte en la Grieta!' })
      .setTimestamp(new Date());

    const mentionIds = linkedParticipants
      .map((p) => userByPuuid.get(p.puuid)?.discordId)
      .filter((id): id is string => id !== undefined);
    const content = `🔍 **¡Stack detectado!** Estás en partida con otros miembros del servidor: ${mentionIds
      .map((id) => `<@${id}>`)
      .join(' ')}`;

    const mensaje = await channel.send({
      content,
      embeds: [embed],
      allowedMentions: { users: mentionIds },
    });
    logger.info('Anuncio de stack global enviado', {
      gameId: game.gameId,
      linkedCount: mentionIds.length,
    });
    return mensaje.id;
  }

  /**
   * Canal dedicado de alertas de scouting/stacks: `bot_channels` -> `scouting`
   * (idempotente vía `ensureScoutingChannel`). ENRUTAMIENTO ESTRICTO: sin
   * fallback a #chat-ligoleyen ni a otros canales; si no se puede resolver,
   * devuelve null y el llamador omite el envío con WARN.
   */
  private async getScoutingChannel(): Promise<TextChannel | null> {
    const context = this.options.context;
    const guild =
      context.client.guilds.cache.get(context.config.discordGuildId) ??
      (await context.client.guilds.fetch(context.config.discordGuildId).catch(() => null));
    if (!guild) {
      logger.warn('Guild no disponible para resolver el canal de scouting', {
        guildId: context.config.discordGuildId,
      });
      return null;
    }
    return ensureScoutingChannel(guild, context.database);
  }

  // ── Dedupe de avisos de scouting (live_scout_alerts + cache en memoria) ───

  private alertCacheKey(guildId: string, gameId: string, channelId: string): string {
    return `${guildId}:${gameId}:${channelId}`;
  }

  private isCachedAlert(guildId: string, gameId: string, channelId: string): boolean {
    const key = this.alertCacheKey(guildId, gameId, channelId);
    const publishedAt = this.publishedAlertCache.get(key);
    if (publishedAt === undefined) return false;
    if (Date.now() - publishedAt > ALERT_CACHE_TTL_MS) {
      this.publishedAlertCache.delete(key);
      return false;
    }
    return true;
  }

  private cachePublishedAlert(guildId: string, gameId: string, channelId: string): void {
    const now = Date.now();
    this.publishedAlertCache.set(this.alertCacheKey(guildId, gameId, channelId), now);
    // Purga perezosa de entradas expiradas.
    for (const [key, timestamp] of this.publishedAlertCache) {
      if (now - timestamp > ALERT_CACHE_TTL_MS) this.publishedAlertCache.delete(key);
    }
  }

  /**
   * ¿Ya existe un aviso para este (guild, gameId, canal)? Consulta primero la
   * cache en memoria (TTL 2 h) y luego Neon (`ended_at IS NULL`). Si la BD
   * falla, la cache es la defensa adicional: sin entrada fresca se permite
   * publicar (el registro en BD fallará y quedará en WARN, pero el aviso no
   * se pierde).
   */
  private async isAlertPublished(
    guildId: string,
    gameId: string,
    channelId: string,
  ): Promise<boolean> {
    if (this.isCachedAlert(guildId, gameId, channelId)) return true;
    try {
      const existing = await this.options.context.database.findActiveLiveScoutAlert(
        guildId,
        gameId,
        channelId,
      );
      if (existing) {
        this.cachePublishedAlert(guildId, gameId, channelId); // re-hidrata la cache
        return true;
      }
      return false;
    } catch (error) {
      logger.warn('No se pudo consultar live_scout_alerts; se usará la cache en memoria', {
        guildId,
        gameId,
        channelId,
        error,
      });
      return false;
    }
  }

  /** Registra el aviso publicado en la cache (TTL 2 h) y en Neon. */
  private async recordAlertSent(
    guildId: string,
    gameId: string,
    channelId: string,
    messageId: string | null,
    membersHash: string,
  ): Promise<void> {
    this.cachePublishedAlert(guildId, gameId, channelId);
    try {
      await this.options.context.database.recordLiveScoutAlert({
        guildId,
        gameId,
        channelId,
        messageId,
        membersHash,
      });
    } catch (error) {
      logger.warn('No se pudo registrar el aviso en live_scout_alerts', {
        guildId,
        gameId,
        channelId,
        error,
      });
    }
  }

  /**
   * Cierra los avisos activos (`ended_at IS NULL`) cuya partida ya no está
   * activa. Exige 2 ciclos consecutivos sin `gameId` activo antes de marcar
   * `ended_at = NOW()` (evita re-avisos por parpadeos de Spectator-V5).
   */
  private async closeEndedScoutAlerts(activeGameIds: Set<string>): Promise<void> {
    try {
      const activeAlerts = await this.options.context.database.listActiveLiveScoutAlerts();
      for (const alert of activeAlerts) {
        const key = this.alertCacheKey(alert.guildId, alert.gameId, alert.channelId);
        if (activeGameIds.has(alert.gameId)) {
          this.scoutAlertMissCounts.delete(key);
          continue;
        }
        const misses = (this.scoutAlertMissCounts.get(key) ?? 0) + 1;
        if (misses < 2) {
          this.scoutAlertMissCounts.set(key, misses);
          continue;
        }
        this.scoutAlertMissCounts.delete(key);
        await this.options.context.database.endLiveScoutAlert(
          alert.guildId,
          alert.gameId,
          alert.channelId,
        );
        logger.info('Aviso de scouting cerrado (partida finalizada)', {
          guildId: alert.guildId,
          gameId: alert.gameId,
          channelId: alert.channelId,
        });
      }
    } catch (error) {
      logger.warn('No se pudo cerrar avisos de scouting finalizados', { error });
    }
  }
}
