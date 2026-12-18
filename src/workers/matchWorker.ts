import type { Client, SendableChannels } from 'discord.js';
import { RANKED_QUEUES } from '../config/constants.js';
import {
  buildGroupMatchReportEmbed,
  buildMatchReportEmbed,
  buildStreakEmbed,
} from '../embeds/matchReportEmbed.js';
import { buildRankChangeEmbed } from '../embeds/rankChangeEmbed.js';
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
      const users = await this.options.context.database.listLinkedUsers();
      const linkedByPuuid = new Map(users.map((u) => [u.puuid, u]));

      // Fase 1: recopila matchIds candidatos (aún no reportados) y completa líneas base.
      const candidateMatchIds = new Set<string>();
      for (const user of users) {
        try {
          const matchIds = await this.options.context.riot.getRankedMatchIds(
            user.puuid,
            this.options.historyCount,
            { fresh: true },
          );
          for (const matchId of matchIds) {
            const existing = await this.options.context.database.getMatchReport(
              matchId,
              user.puuid,
            );
            if (existing?.status === 'sent' || existing?.status === 'ignored') continue;
            if (existing?.status === 'baseline') {
              if (!existing.payloadJson) await this.backfillBaseline(user, matchId);
              continue;
            }
            candidateMatchIds.add(matchId);
          }
        } catch (error) {
          logger.error('Falló la revisión del historial de un usuario', {
            discordId: user.discordId,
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
      for (const user of users) {
        try {
          await this.checkRankChanges(user);
        } catch (error) {
          logger.error('Falló la revisión de rango de un usuario', {
            discordId: user.discordId,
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
  private async backfillBaseline(user: LinkedUser, matchId: string): Promise<void> {
    const { context } = this.options;
    const match = await context.riot.getMatch(matchId);
    const performance = extractMatchPerformance(match, user.puuid);
    if (!performance) return;
    await context.database.updateMatchReportStats(matchId, user.puuid, {
      queueId: performance.queueId,
      championId: performance.championId,
      win: performance.win,
      playedAt: performance.gameCreation,
      payloadJson: null,
    });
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

    try {
      await this.sendMatchAnnouncement(channel, pending);
      for (const item of pending) {
        await context.database.markMatchReportSent(matchId, item.user.puuid);
      }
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

  private async sendStreakAlert(user: LinkedUser, payload: MatchReportPayload): Promise<void> {
    const { context } = this.options;
    const history = await context.database.listMatchHistory(user.puuid, 20);
    const streak = computeStreak(history);
    if (!streak || streak.count < 3) return;

    const streakEmbed = buildStreakEmbed(payload, streak);
    if (!streakEmbed) return;
    const channel = await this.getRankChannel();
    if (!channel) return;
    await channel.send({
      content: `<@${user.discordId}>`,
      embeds: [streakEmbed],
      allowedMentions: { users: [user.discordId] },
    });
  }

  /** Compara el rango actual con el guardado y anuncia con sarcasmo al canal de rangos. */
  private async checkRankChanges(user: LinkedUser): Promise<void> {
    const { context } = this.options;
    const ranks = await context.riot.getRankSet(user.puuid, { fresh: true });

    for (const queue of RANKED_QUEUES) {
      const current = ranks[queue.key];
      const previous = await context.database.getRankState(user.puuid, current.queueType);
      await context.database.saveRankState(current);
      if (!previous) continue;

      const change = classifyRankChange(previous, current);
      if (!change) continue;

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
  }

  private async getMatchChannel(): Promise<SendableChannels | null> {
    return this.getSendableChannel(this.options.context.config.matchReportsChannelId);
  }

  private async getRankChannel(): Promise<SendableChannels | null> {
    return this.getSendableChannel(this.options.context.config.rankAlertsChannelId);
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
