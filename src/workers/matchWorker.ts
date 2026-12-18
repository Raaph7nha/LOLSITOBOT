import type { Client, SendableChannels } from 'discord.js';
import { RANKED_QUEUES } from '../config/constants.js';
import { buildMatchReportEmbed, buildStreakEmbed } from '../embeds/matchReportEmbed.js';
import { buildRankChangeEmbed } from '../embeds/rankChangeEmbed.js';
import type { LinkedUser } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import {
  buildMatchReportPayload,
  extractMatchPerformance,
  isReportablePerformance,
  parseMatchReportPayload,
} from '../utils/matchStats.js';
import { detectRankChange } from '../utils/rank.js';
import { computeStreak } from '../utils/streak.js';

export interface MatchWorkerOptions {
  client: Client;
  context: BotContext;
  channelId: string;
  intervalMs: number;
  historyCount: number;
}

/**
 * Worker de polling: revisa cada 3 minutos las últimas partidas clasificatorias de
 * los usuarios vinculados, notifica las nuevas, detecta rachas y cambios de liga.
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
      for (const user of users) {
        try {
          await this.processUser(user);
        } catch (error) {
          logger.error('Falló el procesamiento de un usuario en el worker', {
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

  private async processUser(user: LinkedUser): Promise<void> {
    const { context } = this.options;
    const matchIds = await context.riot.getRankedMatchIds(user.puuid, this.options.historyCount, {
      fresh: true,
    });

    for (const matchId of matchIds) {
      const existing = await context.database.getMatchReport(matchId, user.puuid);
      if (existing?.status === 'sent' || existing?.status === 'ignored') continue;

      if (existing?.status === 'baseline') {
        // Línea base: solo completamos estadísticas para poder calcular rachas.
        if (existing.payloadJson) continue;
        await this.backfillBaseline(user, matchId);
        continue;
      }

      await this.detectNewMatch(user, matchId);
    }

    await this.flushPendingReports(user);
    await this.checkRankChanges(user);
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

  /** Detecta y registra una partida nueva aún no notificada. */
  private async detectNewMatch(user: LinkedUser, matchId: string): Promise<void> {
    const { context } = this.options;
    const match = await context.riot.getMatch(matchId);
    const performance = extractMatchPerformance(match, user.puuid);
    if (!performance) return;

    if (!isReportablePerformance(performance)) {
      await context.database.markMatchReportIgnored(matchId, user.puuid, user.discordId);
      return;
    }

    const payload = buildMatchReportPayload(user, performance, null);
    await context.database.insertMatchReport({
      matchId,
      puuid: user.puuid,
      discordId: user.discordId,
      queueId: performance.queueId,
      championId: performance.championId,
      win: performance.win,
      playedAt: performance.gameCreation,
      status: 'pending',
      payloadJson: JSON.stringify(payload),
    });
  }

  /** Envía al canal los reportes pendientes y los marca como enviados. */
  private async flushPendingReports(user: LinkedUser): Promise<void> {
    const { context } = this.options;
    const pending = await context.database.listPendingMatchReports(user.puuid);
    if (pending.length === 0) return;

    const channel = await this.getChannel();
    if (!channel) return;

    for (const row of pending) {
      try {
        const payload = parseMatchReportPayload(row.payloadJson);
        const history = await context.database.listMatchHistory(user.puuid, 20);
        const streak = computeStreak(history);

        const reportEmbed = await buildMatchReportEmbed(payload, context.ddragon);
        const streakEmbed = buildStreakEmbed(payload, streak);
        await channel.send({
          embeds: streakEmbed ? [reportEmbed, streakEmbed] : [reportEmbed],
          allowedMentions: { parse: [] },
        });
        await context.database.markMatchReportSent(row.matchId, row.puuid);
      } catch (error) {
        logger.error('No se pudo enviar el reporte de partida', {
          matchId: row.matchId,
          discordId: user.discordId,
          error,
        });
        await context.database.markMatchReportFailed(
          row.matchId,
          row.puuid,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  /** Compara el rango actual con el guardado y anuncia ascensos o descensos. */
  private async checkRankChanges(user: LinkedUser): Promise<void> {
    const { context } = this.options;
    const ranks = await context.riot.getRankSet(user.puuid, { fresh: true });

    for (const queue of RANKED_QUEUES) {
      const current = ranks[queue.key];
      const previous = await context.database.getRankState(user.puuid, current.queueType);
      await context.database.saveRankState(current);
      if (!previous) continue;

      const change = detectRankChange(previous, current);
      if (!change) continue;

      const channel = await this.getChannel();
      if (!channel) return;

      const embed = buildRankChangeEmbed({
        user,
        queueLabel: queue.label,
        before: previous,
        after: current,
        change,
      });
      await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
      logger.info('Cambio de rango detectado', {
        discordId: user.discordId,
        queue: queue.key,
        kind: change.kind,
      });
    }
  }

  private async getChannel(): Promise<SendableChannels | null> {
    try {
      const channel = await this.options.client.channels.fetch(this.options.channelId);
      if (!channel || !channel.isSendable()) {
        logger.error('El canal configurado no existe o no admite mensajes', {
          channelId: this.options.channelId,
        });
        return null;
      }
      return channel;
    } catch (error) {
      logger.error('No se pudo acceder al canal configurado', { error });
      return null;
    }
  }
}
