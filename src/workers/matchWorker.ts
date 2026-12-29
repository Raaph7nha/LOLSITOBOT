import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type Client,
  type SendableChannels,
} from 'discord.js';
import { RANKED_QUEUES } from '../config/constants.js';
import {
  buildGroupMatchReportEmbed,
  buildMatchReportEmbed,
  buildStreakEmbed,
} from '../embeds/matchReportEmbed.js';
import { buildRankChangeEmbed } from '../embeds/rankChangeEmbed.js';
import { maybeRoastPendingMatch } from '../services/roastService.js';
import { syncUserRolesAsync } from '../services/roleSyncService.js';
import type { LinkedUser, MatchReportPayload } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import {
  buildMatchReportPayload,
  extractMatchPerformance,
  isReportablePerformance,
} from '../utils/matchStats.js';
import { classifyRankChange } from '../utils/rank.js';
import { computeStreak } from '../utils/streak.js';

export interface MatchWorkerOptions {
  client: Client;
  context: BotContext;
  channelId: string;
  intervalMs: number;
  historyCount: number;
}

interface PendingReport {
  user: LinkedUser;
  payload: MatchReportPayload;
  inserted: boolean;
}

/**
 * Worker de polling (Match-V5): agrupa las partidas terminadas por `matchId`,
 * envía un embed individual (1 vinculado) o grupal (2+) con menciones al canal de
 * reportes, manda rachas/tilt y cambios de rango al canal de rangos, y detecta
 * ascensos/descensos/caídas de LP con sarcasmo.
 */
export class MatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  /** Evita repetir la oferta de configuración del canal de reportes por proceso. */
  private setupOfferSent = false;

  constructor(private readonly options: MatchWorkerOptions) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    this.timer.unref?.();
    logger.info('Worker de partidas iniciado', { intervalMs: this.options.intervalMs });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const usuarios = await this.options.context.database.listLinkedUsers();
      const linkedByPuuid = new Map(usuarios.map((u) => [u.puuid, u]));

      // Fase 0: auto-sincronización de Riot IDs de LoL por PUUID (Account-V1
      // `by-puuid`): si el usuario cambió su `Nombre#TAG` en Riot, se actualiza
      // `game_name`/`tag_line` en la BD (SOLO campos de LoL) antes de procesar
      // partidas, de modo que reportes, roles y menciones reflejen la
      // identidad vigente. Nunca rompe el ciclo.
      await this.syncRiotIdentities(usuarios);

      // Fase 1: recopila matchIds candidatos (aún no reportados) y completa líneas base.
      const candidateMatchIds = new Set<string>();
      for (const usuario of usuarios) {
        try {
          const matchIds = await this.options.context.riot.getRankedMatchIds(
            usuario.puuid,
            this.options.historyCount,
            { fresh: true },
          );
          for (const matchId of matchIds) {
            const existing = await this.options.context.database.getMatchReport(
              matchId,
              usuario.puuid,
            );
            if (existing?.status === 'sent' || existing?.status === 'ignored') continue;
            if (existing?.status === 'baseline') {
              if (!existing.payloadJson) await this.backfillBaseline(usuario, matchId);
              continue;
            }
            candidateMatchIds.add(matchId);
          }
        } catch (error) {
          logger.error('Falló la revisión del historial de un usuario', {
            discordId: usuario.discordId,
            error,
          });
        }
      }

      // Fase 2: procesa cada partida candidata (agrupa los vinculados por matchId).
      for (const matchId of candidateMatchIds) {
        try {
          await this.processCandidateMatch(matchId, linkedByPuuid);
        } catch (error) {
          logger.error('Falló el procesamiento de una partida', { matchId, error });
        }
      }

      // Fase 3: cambios de rango (canal de rangos + mención).
      for (const usuario of usuarios) {
        try {
          await this.checkRankChanges(usuario);
        } catch (error) {
          logger.error('Falló la revisión de rango de un usuario', {
            discordId: usuario.discordId,
            error,
          });
        }
      }

      await this.options.context.database.deleteExpiredCache();
    } finally {
      this.running = false;
    }
  }

  /** Completa los datos de una partida de línea base sin generar notificación. */
  private async backfillBaseline(usuario: LinkedUser, matchId: string): Promise<void> {
    const { context } = this.options;
    const match = await context.riot.getMatch(matchId);
    const performance = extractMatchPerformance(match, usuario.puuid);
    if (!performance) return;
    await context.database.updateMatchReportStats(matchId, usuario.puuid, {
      queueId: performance.queueId,
      championId: performance.championId,
      win: performance.win,
      playedAt: performance.gameCreation,
      payloadJson: null,
    });
  }

  /**
   * Auto-sincronización de Riot IDs de LoL por PUUID: Account-V1
   * (`riot/account/v1/accounts/by-puuid`) devuelve la identidad VIGENTE de una
   * cuenta — el PUUID no cambia aunque el usuario cambie su `Nombre#TAG`. Si
   * difiere de `game_name`/`tag_line` en la BD, se persiste con
   * `syncLoLIdentity` (SOLO campos de LoL: los datos de VALORANT
   * `valorant_riot_id`/`valorant_puuid`/`valorant_enabled`, el historial de
   * partidas y los rangos quedan intactos).
   *
   * La consulta usa `fresh: true` (la caché de cuenta es de 24 h) para detectar
   * el cambio de nick sin demora. Un fallo por usuario (API caída, 404…) se
   * loguea en DEBUG y el ciclo continúa con el siguiente: nunca rompe el
   * worker ni los reportes.
   */
  private async syncRiotIdentities(usuarios: LinkedUser[]): Promise<void> {
    const { context } = this.options;
    for (const usuario of usuarios) {
      try {
        const account = await context.riot.getAccountByPuuid(usuario.puuid, { fresh: true });
        if (
          account.gameName === usuario.gameName &&
          account.tagLine === usuario.tagLine
        ) {
          continue;
        }
        const anterior = `${usuario.gameName}#${usuario.tagLine}`;
        await context.database.syncLoLIdentity(
          usuario.discordId,
          account.gameName,
          account.tagLine,
        );
        // Mantiene coherente el ciclo en curso (reportes/roles de esta pasada
        // usan la fila ya actualizada).
        usuario.gameName = account.gameName;
        usuario.tagLine = account.tagLine;
        logger.info('Riot ID de LoL sincronizado tras cambio de nick (Account-V1 por PUUID)', {
          discordId: usuario.discordId,
          anterior,
          nuevo: `${account.gameName}#${account.tagLine}`,
        });
      } catch (error) {
        logger.debug('No se pudo sincronizar el Riot ID de LoL por PUUID; se continúa el ciclo', {
          discordId: usuario.discordId,
          error,
        });
      }
    }
  }

  private async processCandidateMatch(
    matchId: string,
    linkedByPuuid: Map<string, LinkedUser>,
  ): Promise<void> {
    const { context } = this.options;
    const match = await context.riot.getMatch(matchId);
    const linkedParticipants = match.info.participants.filter((p) =>
      linkedByPuuid.has(p.puuid),
    );
    if (linkedParticipants.length === 0) return;

    const pending: PendingReport[] = [];
    for (const participant of linkedParticipants) {
      const user = linkedByPuuid.get(participant.puuid);
      if (!user) continue;
      const existing = await context.database.getMatchReport(matchId, participant.puuid);
      // Ya reportado/ignorado/línea base → no se vuelve a notificar.
      if (existing && existing.status !== 'pending') continue;

      const performance = extractMatchPerformance(match, participant.puuid);
      if (!performance) continue;
      if (!isReportablePerformance(performance)) {
        if (!existing) {
          await context.database.markMatchReportIgnored(
            matchId,
            participant.puuid,
            user.discordId,
          );
        }
        continue;
      }

      const payload = buildMatchReportPayload(user, performance, null);
      pending.push({ user, payload, inserted: !existing });
    }
    if (pending.length === 0) return;

    // Registra el matchId para todos los integrantes involucrados (nunca duplicados).
    for (const item of pending) {
      if (!item.inserted) continue;
      await context.database.insertMatchReport({
        matchId,
        puuid: item.user.puuid,
        discordId: item.user.discordId,
        queueId: item.payload.queueId,
        championId: item.payload.championId,
        win: item.payload.win,
        playedAt: item.payload.gameCreation,
        status: 'pending',
        payloadJson: JSON.stringify(item.payload),
      });
    }

    const channel = await this.getMatchChannel();
    if (!channel) return; // deja pending para reintentar en el próximo ciclo

    let announced = false;
    try {
      await this.sendMatchAnnouncement(channel, pending);
      for (const item of pending) {
        await context.database.markMatchReportSent(matchId, item.user.puuid);
      }
      announced = true;
    } catch (error) {
      logger.error('No se pudo enviar el anuncio de partida', { matchId, error });
      for (const item of pending) {
        await context.database.markMatchReportFailed(
          matchId,
          item.user.puuid,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (!announced) return;

    // Comentarios sarcásticos en el canal de reportes (cooldown estricto de 1 h por
    // persona + dedup por match_id; solo tras un anuncio exitoso). Nunca
    // bloquea el ciclo: cada evaluación captura sus propios errores.
    const linkedPuuids = new Set(linkedByPuuid.keys());
    for (const item of pending) {
      await maybeRoastPendingMatch(context, item, match, linkedPuuids).catch(
        (error: unknown) =>
          logger.warn('[roast] falló la evaluación de un comentario', {
            matchId,
            discordId: item.user.discordId,
            error,
          }),
      );
    }
  }

  private async sendMatchAnnouncement(
    channel: SendableChannels,
    pending: PendingReport[],
  ): Promise<void> {
    const { context } = this.options;

    if (pending.length === 1) {
      const item = pending[0]!;
      const reportEmbed = await buildMatchReportEmbed(item.payload, context.ddragon);
      await channel.send({
        content: `<@${item.user.discordId}>`,
        embeds: [reportEmbed],
        allowedMentions: { users: [item.user.discordId] },
      });
    } else {
      const payloads = pending.map((item) => item.payload);
      const groupEmbed = await buildGroupMatchReportEmbed(payloads, context.ddragon);
      const mentionIds = pending.map((item) => item.user.discordId);
      await channel.send({
        content: mentionIds.map((id) => `<@${id}>`).join(' '),
        embeds: [groupEmbed],
        allowedMentions: { users: mentionIds },
      });
    }

    // Rachas / tilt → canal de rangos (con mención a la persona involucrada).
    for (const item of pending) {
      await this.sendStreakAlert(item.user, item.payload);
    }
  }

  private async sendStreakAlert(usuario: LinkedUser, payload: MatchReportPayload): Promise<void> {
    const { context } = this.options;
    const history = await context.database.listMatchHistory(usuario.puuid, 20);
    const streak = computeStreak(history);
    if (!streak || streak.count < 3) return;

    const streakEmbed = buildStreakEmbed(payload, streak);
    if (!streakEmbed) return;
    const channel = await this.getRankChannel();
    if (!channel) return;
    await channel.send({
      content: `<@${usuario.discordId}>`,
      embeds: [streakEmbed],
      allowedMentions: { users: [usuario.discordId] },
    });
  }

  /** Compara el rango actual con el guardado y anuncia con sarcasmo al canal de rangos. */
  private async checkRankChanges(user: LinkedUser): Promise<void> {
    const { context } = this.options;
    const ranks = await context.riot.getRankSet(user.puuid, { fresh: true });
    let rankChanged = false;

    for (const queue of RANKED_QUEUES) {
      const current = ranks[queue.key];
      const previous = await context.database.getRankState(user.puuid, current.queueType);
      await context.database.saveRankState(current);
      if (!previous) {
        // Primer guardado de este queue: los roles aún pueden estar desactualizados.
        rankChanged = true;
        continue;
      }

      const change = classifyRankChange(previous, current);
      if (!change) continue;
      rankChanged = true;

      const channel = await this.getRankChannel();
      if (!channel) return;

      const embed = buildRankChangeEmbed({
        user,
        queueLabel: queue.label,
        before: previous,
        after: current,
        change,
      });
      await channel.send({
        content: `<@${user.discordId}>`,
        embeds: [embed],
        allowedMentions: { users: [user.discordId] },
      });
      logger.info('Cambio de rango detectado', {
        discordId: user.discordId,
        queue: queue.key,
        kind: change.kind,
      });
    }

    // El rango guardado cambió (o se completó por primera vez): sincroniza los
    // roles automáticos de rango/main sin bloquear el ciclo del worker.
    if (rankChanged) {
      syncUserRolesAsync(context, user.discordId, 'cambio de rango en el worker');
    }
  }

  private async getMatchChannel(): Promise<SendableChannels | null> {
    // `bot_channels` manda; si `match_reports` aún no está configurado, se usa
    // el canal actual y se ofrece al admin el botón de configuración (una vez).
    const configured = await this.options.context.database
      .getBotChannel('match_reports')
      .catch(() => null);
    const channelId =
      configured?.channelId ?? this.options.context.config.matchReportsChannelId;
    const channel = await this.getSendableChannel(channelId);
    if (channel && !configured) {
      await this.offerMatchChannelSetup(channel);
    }
    return channel;
  }

  private async getRankChannel(): Promise<SendableChannels | null> {
    const configured = await this.options.context.database
      .getBotChannel('rank_alerts')
      .catch(() => null);
    return this.getSendableChannel(
      configured?.channelId ?? this.options.context.config.rankAlertsChannelId,
    );
  }

  /** Ofrece (una vez por proceso) los botones de configuración al admin. */
  private async offerMatchChannelSetup(channel: SendableChannels): Promise<void> {
    if (this.setupOfferSent) return;
    this.setupOfferSent = true;
    try {
      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(0x3498db)
            .setTitle('⚙️ Canal de reportes no configurado')
            .setDescription(
              'Los reportes post-partida se publican aquí porque `match_reports` no está ' +
                'configurado en `bot_channels`. Un admin puede configurarlo con los botones.',
            )
            .setTimestamp(new Date()),
        ],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId('chan:pick:match_reports')
              .setLabel('Usar canal existente')
              .setEmoji('📌')
              .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
              .setCustomId('chan:new:match_reports')
              .setLabel('Crear canal nuevo con permisos')
              .setEmoji('✨')
              .setStyle(ButtonStyle.Success),
          ),
        ],
      });
    } catch (error) {
      logger.warn('No se pudo ofrecer la configuración del canal de reportes', { error });
    }
  }

  private async getSendableChannel(channelId: string): Promise<SendableChannels | null> {
    try {
      const channel = await this.options.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) {
        logger.error('El canal configurado no existe o no admite mensajes', { channelId });
        return null;
      }
      return channel;
    } catch (error) {
      logger.error('No se pudo acceder al canal', { channelId, error });
      return null;
    }
  }
}
