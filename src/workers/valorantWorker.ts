import {
  EmbedBuilder,
} from 'discord.js';
import { DEFAULT_VALORANT_REPORTS_CHANNEL_ID, VALORANT_COLORS } from '../config/constants.js';
import type { ValorantMatchStats, ValorantMatchReportStatus } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { publishCardToForumGallery } from '../services/forumGalleryService.js';
import { logger } from '../utils/logger.js';

/**
 * Pausa mínima entre consultas de jugadores distintos: la capa gratuita de
 * HenrikDev permite 30 req/min; espaciar los jugadores (≥3 s) evita 429 y
 * deja margen para las peticiones de otros módulos.
 */
const PLAYER_PAUSE_MS = 3_000;

/** Pausa entre operaciones (no bloquea el event loop más de lo necesario). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
 * - Revisa el historial de partidas de todos los usuarios vinculados vía la
 *   API oficial de HenrikDev (`/valorant/v3/matches/latam/...`, región
 *   `latam`): cada partida llega COMPLETA (`metadata`, `players.all_players`,
 *   `teams`), así que no hay una segunda llamada de "detalles" por partida ni
 *   consumo del rate limit de LoL (`/lol/match/v5`).
 * - Detecta partidas nuevas (dedup por match_id + puuid).
 * - Publica reportes en `reportes-valorant` (`bot_channels` → `valorant_reports`;
 *   fallback `1557880079407906909` hasta el primer `/setup valorant`) y sus
 *   tarjetas en el foro `cronicas-valorant` (`bot_channels` → `valorant_forum`).
 *   TODAS las publicaciones van con `allowedMentions: { parse: [] }`
 *   (sin @everyone/@here ni pings directos).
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

    for (let indice = 0; indice < usuarios.length; indice += 1) {
      const usuario = usuarios[indice];
      if (!usuario) continue;

      // Espacia las consultas entre jugadores activos (≥3 s) para respetar la
      // capa gratuita de HenrikDev (30 req/min).
      if (indice > 0) await sleep(PLAYER_PAUSE_MS);

      try {
        // Historial de partidas vía HenrikDev (name+TAG del Riot ID efectivo
        // de VALORANT; el PUUID objetivo extrae las stats del jugador dentro
        // de cada partida). size ≤ 10 (límite de HenrikDev por petición).
        const historial = await context.valorant.getMatchHistory(
          usuario.gameName,
          usuario.tagLine,
          this.options.historyCount,
          usuario.puuid,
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

          // El historial de HenrikDev ya trae la partida completa: el jugador
          // objetivo viene mapeado en `partida.player` (sin segunda llamada).
          const jugador = partida.player;

          // Crear el reporte
          const reporte: ValorantMatchStats = {
            puuid: usuario.puuid,
            discordId: usuario.discordId,
            gameName: usuario.gameName,
            tagLine: usuario.tagLine,
            matchId,
            map: partida.map,
            mode: partida.gameMode,
            teamId: jugador.teamId,
            won: jugador.won,
            kills: jugador.kills,
            deaths: jugador.deaths,
            assists: jugador.assists,
            acs: jugador.acs,
            score: jugador.score,
            // Rondas del equipo del jugador (HenrikDev `teams.red/blue`);
            // se persisten en valorant_match_reports y salen en el embed.
            roundsWon: partida.roundsWon ?? null,
            roundsLost: partida.roundsLost ?? null,
            agent: jugador.agent,
            playedAt: partida.gameCreation,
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
              map: partida.map,
              agent: jugador.agent,
              result: jugador.won ? 'victoria' : 'derrota',
            });

            // Publicar el reporte
            await this.publicarReporte(reporte, partida, context);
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

      // Publicar SIN menciones @everyone/@here (anti-spam de la subcomunidad).
      await channel.send({
        content: `Partida de Valorant de ${reporte.gameName}#${reporte.tagLine}`,
        embeds: [embed],
        allowedMentions: { parse: [] }, // SIN menciones
      });

      // Tarjeta del foro de crónicas (`cronicas-valorant`): también sin
      // menciones; si el foro aún no está configurado se omite en silencio.
      await this.publicarTarjetaForo(reporte, partida, context);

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
    // Rondas por equipo desde `teams.red/blue` de HenrikDev (rounds_won/lost
    // del equipo del jugador); 0 si la partida no las trae.
    const rondasGanadas = partida.roundsWon ?? 0;
    const rondasPerdidas = partida.roundsLost ?? 0;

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
          value: `K/D/A: **${reporte.kills}/${reporte.deaths}/${reporte.assists}**\nACS: **${reporte.acs}**\nRonda: **${rondasGanadas} - ${rondasPerdidas}**`,
          inline: false,
        },
      )
      .setTimestamp();

    return embed;
  }

  /**
   * Publica la tarjeta del reporte como post del foro `cronicas-valorant`
   * (`bot_channels` → `valorant_forum`, espejo de `cronicas-grieta`). SIEMPRE
   * con `allowedMentions: { parse: [] }`: sin @everyone/@here ni pings.
   * Nunca lanza: si el foro no está configurado o falla, el reporte de texto
   * ya quedó publicado y el fallo solo se loguea.
   */
  private async publicarTarjetaForo(
    reporte: ValorantMatchStats,
    partida: any,
    context: BotContext,
  ): Promise<void> {
    try {
      const forumConfig = await context.database
        .getBotChannel('valorant_forum')
        .catch(() => null);
      if (!forumConfig?.channelId) return; // aún no se corrió /setup valorant

      const resultado = reporte.won ? 'Victoria' : 'Derrota';
      const mapa = partida.map || 'Desconocido';
      const modo = partida.gameMode || 'Desconocido';
      const kda =
        reporte.deaths === 0
          ? String(reporte.kills)
          : (reporte.kills / reporte.deaths).toFixed(2);

      const result = await publishCardToForumGallery(context.client, forumConfig.channelId, {
        name: `🎯 ${reporte.gameName}#${reporte.tagLine} · ${mapa} · ${resultado}`,
        text: `**${reporte.gameName}#${reporte.tagLine}** — ${resultado} en ${mapa} (${modo}).`,
        imageUrl: null,
        color: VALORANT_COLORS.brand,
        tag: null,
        fields: [
          { name: '🕵️ Agente', value: reporte.agent, inline: true },
          { name: '📊 K/D/A', value: `${reporte.kills}/${reporte.deaths}/${reporte.assists} (${kda})`, inline: true },
          { name: '🎯 ACS', value: String(reporte.acs), inline: true },
        ],
        footer: 'LOLSITO · crónicas Valorant',
        allowedMentions: { parse: [] }, // SIN menciones (anti-spam)
      });

      if (!result.published && result.skippedReason !== 'disabled') {
        logger.warn('[valorant] No se pudo publicar la tarjeta en cronicas-valorant', {
          matchId: reporte.matchId,
          skippedReason: result.skippedReason,
        });
      }
    } catch (error) {
      logger.warn('[valorant] Falló la tarjeta del foro de crónicas (no crítica)', {
        matchId: reporte.matchId,
        error,
      });
    }
  }

  /** Obtiene el canal de reportes de Valorant configurado**. */
  private async obtenerCanalReportes(context: BotContext): Promise<string | null> {
    // 1) Entrada viva de `/setup valorant` (bot_channels → valorant_reports).
    const configured = await context.database.getBotChannel('valorant_reports').catch(() => null);
    if (configured?.channelId) {
      return configured.channelId;
    }

    // 2) Fallback de emergencia: #reportes-lolsito mientras no se haya
    //    corrido `/setup valorant` (nunca el canal genérico de LoL).
    return DEFAULT_VALORANT_REPORTS_CHANNEL_ID;
  }
}
