import {
  EmbedBuilder,
} from 'discord.js';
import { VALORANT_COLORS } from '../config/constants.js';
import type { ValorantMatchStats, ValorantMatchReportStatus } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { logger } from '../utils/logger.js';

/** Interfaz para el contexto de Valorant del worker**. */
interface ValorantWorkerContext {
  client: any; // Client de Discord
  context: BotContext;
  intervalMs: number;
  historyCount: number;
}

/** Worker de polling para partidas de Valorant**.
 *
 * Este worker:
 * - Revisa el historial de partidas de todos los usuarios vinculados.
 * - Detecta partidas nuevas (dedup por match_id + puuid).
 * - Publica reportes en el canal configurado (sin menciones @everyone/@here).
 * - Integra con el sistema de roast y digest existente.
 */
export class ValorantWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(private readonly options: ValorantWorkerContext) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    this.timer.unref?.();
    logger.info('Worker de Valorant iniciado', { intervalMs: this.options.intervalMs });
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
      await this.processMatches();
    } catch (error) {
      logger.error('Error en el poller de Valorant', { error });
    } finally {
      this.running = false;
    }
  }

  /** Procesa las partidas de Valorant de los usuarios vinculados**. */
  private async processMatches(): Promise<void> {
    const { context } = this.options;
    const usuarios = await context.database.listValorantAccounts();

    if (usuarios.length === 0) {
      logger.debug('[valorant] No hay usuarios vinculados para procesar');
      return;
    }

    const processedMatches = new Set<string>();

    for (const usuario of usuarios) {
      try {
        // Obtener historial de partidas desde la API de Valorant
        const historial = await context.valorant.getMatchHistory(
          usuario.puuid,
          this.options.historyCount,
          true,
        );

        for (const partida of historial) {
          const matchId = partida.matchId;

          // Saltar si ya se procesó en este tick
          if (processedMatches.has(matchId)) continue;

          // Verificar si ya existe en la base de datos
          const existing = await context.database.getValorantMatchReport(
            matchId,
            usuario.puuid,
          );

          if (existing) {
            processedMatches.add(matchId);
            continue;
          }

          // Obtener detalles completos de la partida
          const detalles = await context.valorant.getMatchDetails(matchId);
          if (!detalles) continue;

          // Encontrar al jugador en los detalles
          const jugador = detalles.player;
          if (!jugador) continue;

          // Crear el reporte
          const reporte: ValorantMatchStats = {
            puuid: usuario.puuid,
            discordId: usuario.discordId,
            gameName: usuario.gameName,
            tagLine: usuario.tagLine,
            matchId,
            map: detalles.map,
            mode: detalles.gameMode,
            teamId: jugador.teamId,
            won: jugador.won,
            kills: jugador.kills,
            deaths: jugador.deaths,
            assists: jugador.assists,
            acs: jugador.acs,
            score: jugador.score,
            agent: jugador.agent,
            playedAt: detalles.gameCreation,
            status: 'pending' as ValorantMatchReportStatus,
            payloadJson: null,
            createdAt: new Date().toISOString(),
            sentAt: null,
            attempts: 0,
            lastError: null,
          };

          // Insertar el reporte
          const inserted = await context.database.insertValorantMatchReport({
            ...reporte,
            status: 'pending',
          });

          if (inserted) {
            processedMatches.add(matchId);
            logger.info('[valorant] Partida procesada', {
              matchId,
              discordId: usuario.discordId,
              map: detalles.map,
              agent: jugador.agent,
              result: jugador.won ? 'victoria' : 'derrota',
            });

            // Publicar el reporte
            await this.publicarReporte(reporte, detalles, context);
          }
        }
      } catch (error) {
        logger.error('Error procesando historial de Valorant', {
          discordId: usuario.discordId,
          error,
        });
      }
    }
  }

  /** Publica un reporte de Valorant en el canal configurado**. */
  private async publicarReporte(
    reporte: ValorantMatchStats,
    partida: any,
    context: BotContext,
  ): Promise<void> {
    // Obtener el canal de reportes
    const channelId = await this.obtenerCanalReportes(context);
    if (!channelId) {
      logger.warn('[valorant] No se encontró canal de reportes configurado');
      return;
    }

    try {
      const channel = await context.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) {
        logger.warn('[valorant] El canal de reportes no existe o no admite mensajes', {
          channelId,
        });
        return;
      }

      // Crear el embed del reporte
      const embed = this.crearEmbedReporte(reporte, partida);

      // Publicar SIN menciones @everyone/@here
      await channel.send({
        content: `Partida de Valorant de ${reporte.gameName}#${reporte.tagLine}`,
        embeds: [embed],
        allowedMentions: { parse: [] }, // SIN menciones
      });

      // Marcar como enviado
      await context.database.markValorantMatchReportSent(
        reporte.matchId,
        reporte.puuid,
      );

      logger.info('[valorant] Reporte publicado', {
        matchId: reporte.matchId,
        channelId,
      });
    } catch (error) {
      logger.error('[valorant] Error al publicar reporte', {
        matchId: reporte.matchId,
        error,
      });
      await context.database.markValorantMatchReportFailed(
        reporte.matchId,
        reporte.puuid,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** Crea el embed visual para el reporte de Valorant**. */
  private crearEmbedReporte(reporte: ValorantMatchStats, partida: any): EmbedBuilder {
    const resultado = reporte.won ? '🟢 Victoria' : '🔴 Derrota';
    const kda = reporte.deaths === 0 ? reporte.kills : (reporte.kills / reporte.deaths).toFixed(2);
    const mapa = partida.map || 'Desconocido';
    const modo = partida.gameMode || 'Desconocido';

    const embed = new EmbedBuilder()
      .setColor(VALORANT_COLORS.brand)
      .setTitle(`🎯 Reporte de Valorant - ${mapa}`)
      .setDescription(`**${resultado}** · ${modo}`)
      .addFields(
        {
          name: '🕵️ Agente',
          value: reporte.agent,
          inline: true,
        },
        {
          name: '🏆 Resultado',
          value: resultado,
          inline: true,
        },
        {
          name: '📊 Estadísticas',
          value: `K/D/A: **${reporte.kills}/${reporte.deaths}/${reporte.assists}**\nACS: **${reporte.acs}**\nRonda: **${partida.teams?.[0]?.score?.rounds ?? 0} - ${partida.teams?.[1]?.score?.rounds ?? 0}**`,
          inline: false,
        },
      )
      .setTimestamp();

    return embed;
  }

  /** Obtiene el canal de reportes de Valorant configurado**. */
  private async obtenerCanalReportes(context: BotContext): Promise<string | null> {
    // Primero verificar en bot_channels
    const configured = await context.database.getBotChannel('valorant_reports').catch(() => null);
    if (configured?.channelId) {
      return configured.channelId;
    }

    // Fallback al canal por defecto
    return context.config.matchReportsChannelId;
  }
}