import {
  EmbedBuilder,
} from 'discord.js';
import { DEFAULT_VALORANT_REPORTS_CHANNEL_ID, VALORANT_COLORS } from '../config/constants.js';
import type { ValorantMatch } from '../services/valorant/valorantService.js';
import { getValorantAgentDisplayIcon } from '../services/valorant/valorantAgentCatalog.js';
import { renderValorantChronicleImage } from '../services/valorant/valorantChronicleImageService.js';
import {
  camposExtrasValorant,
  colorEmbedResultado,
  formatearKdaValorant,
  lineaCronicaValorant,
} from '../services/valorant/valorantReporteVisual.js';
import type { ValorantMatchStats, ValorantMatchReportStatus } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { publishCardToForumGallery } from '../services/forumGalleryService.js';
import { isUuidV4OrStandard } from '../services/valorant/valorantClient.js';
import { esErrorUuidInvalido } from '../services/riot/riotApiError.js';
import { advertenciaThrottled } from '../utils/logThrottle.js';
import { logger } from '../utils/logger.js';

/**
 * Pausa mínima entre consultas de jugadores distintos: la capa gratuita de
 * HenrikDev permite 30 req/min; espaciar los jugadores (≥3 s) evita 429 y
 * deja margen para las peticiones de otros módulos.
 */
const PLAYER_PAUSE_MS = 3_000;

/**
 * Control de ráfagas: máximo de reportes NUEVOS publicados por jugador y
 * ciclo. El excedente no se registra: queda "pendiente" y se publica en el
 * siguiente ciclo (dispersión temporal sin saturar Discord).
 */
const MAX_REPORTES_POR_CICLO_JUGADOR = 2;

/** Pausa entre publicaciones consecutivas de Discord (reporte + foro). */
const PUBLICATION_PAUSE_MS = 2_000;

/** Pausa entre operaciones (no bloquea el event loop más de lo necesario). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Clave de deduplicación POR JUGADOR dentro del tick: `(match_id,
 * discord_user_id)`. Dos miembros vinculados que juegan la misma partida
 * (premade) tienen claves DISTINTAS y reciben cada uno su propio reporte;
 * la deduplicación persistente en BD es `(match_id, puuid)`
 * (`valorant_match_reports`), también por jugador. Función pura: la prueban
 * las pruebas unitarias.
 */
export function claveDedupPorJugador(matchId: string, discordId: string): string {
  return `${matchId}|${discordId}`;
}

/** Cuenta de VALORANT tal como la ve el poller (`listValorantAccounts`). */
interface ValorantCuentaPoller {
  discordId: string;
  puuid: string;
  /** Riot ID efectivo de VALORANT (`valorant_riot_id` o fallback LoL). */
  riotId: string;
  gameName: string;
  tagLine: string;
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
 *   fallback `1583450880940965999` hasta el primer `/setup valorant`) y sus
 *   tarjetas en el foro `cronicas-valorant` (`bot_channels` → `valorant_forum`)
 *   SOLO de partidas destacadas (curaduría alineada con `cronicas-grieta`:
 *   Match MVP, K/D/A o ACS sobresalientes, o victoria con ventaja clara).
 *   TODAS las publicaciones van con `allowedMentions: { parse: [] }`
 *   (sin @everyone/@here ni pings directos).
 * - SEMILLA ANTI-BACKFILL: el primer ciclo de un jugador (sin estado previo
 *   en `valorant_match_reports`) marca su historial reciente como visto
 *   (status `baseline`) SIN publicar reportes ni abrir hilos retroactivos.
 *   El rango de timestamps sembrado se loguea (INFO) para auditoría.
 * - SIN FILTRO POR MODO: `swiftplay` (case-insensitive), storm, maximum,
 *   competitive, etc. se publican todos; cada omisión (is_available, sin
 *   metadata, jugador no encontrado, dedup `match_id + puuid`) se loguea en
 *   DEBUG con su motivo.
 * - PUID EFECTIVO: si la vinculación best-effort guardó la cuenta sin
 *   `valorant_puuid`, el poller lo resuelve por name+TAG y hace backfill
 *   (consistencia entre `valorant_enabled`, `valorant_riot_id` y el PUID).
 * - DEDUPLICACIÓN POR JUGADOR (premades): la clave del tick es
 *   `(match_id, discord_id)` (`claveDedupPorJugador`) y la clave persistente
 *   es `(match_id, puuid)` (`valorant_match_reports`). Varios miembros
 *   vinculados en la MISMA partida reciben cada uno su propio embed (agente,
 *   K/D/A y ACS propios); antes la clave era solo `match_id` y únicamente el
 *   primer miembro del premade recibía reporte.
 * - NUNCA se marca una partida como procesada antes de enviar el embed: un
 *   error o 429 en la publicación deja el registro `pending` y se reintenta
 *   en el próximo ciclo (sin duplicar el registro). Un fallo en una cuenta
 *   no detiene el ciclo de las demás.
 * - CONTROL DE RÁFAGAS: máx. 2 reportes nuevos por jugador/ciclo, ≥2 s entre
 *   publicaciones y ≥3 s entre jugadores.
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
        // Diagnóstico de producción: cuenta sondeada e identidad efectiva
        // (valorant_riot_id o fallback de LoL; `valorant_enabled = TRUE` ya
        // está garantizado por `listValorantAccounts`).
        logger.debug('[valorant] Sondeando cuenta vinculada', {
          discordId: usuario.discordId,
          riotId: usuario.riotId,
          puuid: usuario.puuid || '(pendiente de resolución)',
        });

        // Historial de partidas vía HenrikDev. Endpoint PRIORITARIO por PUID
        // (`v3/by-puuid/matches/latam/{puuid}`, estable ante cambios de nick);
        // el name+TAG del Riot ID efectivo queda como fallback (NFC +
        // encodeURIComponent) para cuentas sin PUID resuelto. size ≤ 10
        // (límite de HenrikDev por petición). SIN filtro por modo: swiftplay,
        // storm, maximum, competitive, etc.
        //
        // Ruteo de cuenta (listValorantAccounts): `usuario.gameName`/`tagLine`
        // son la identidad de VALORANT con prioridad `valorant_riot_id` y
        // fallback a la cuenta principal de `juego: ambos` (Riot ID universal,
        // válido también en VALORANT). Solo se devuelven cuentas habilitadas
        // (`valorant_enabled = TRUE`): las exclusivas de LoL no se escanean.
        // Un habilitado que no juegue VALORANT recibe 404 → omisión silenciosa
        // (DEBUG), nunca ERROR ruidoso.
        const historial = await context.valorant.getMatchHistory(
          usuario.gameName,
          usuario.tagLine,
          this.options.historyCount,
          usuario.puuid || null,
          true,
        );

        // ── Resiliencia ante cambio de nick en Riot (auto-refresco por PUID) ──
        // Si el historial por name+TAG sale vacío y la cuenta TIENE PUID, es
        // posible que el Riot ID haya cambiado (HenrikDev responde 404 al
        // name+TAG antiguo). Se resuelve la identidad vigente por
        // `by-puuid/account` (el PUID es estable), se refresca
        // `valorant_riot_id` en la BD (los campos de LoL NO se tocan) y se
        // reintenta la consulta SIN perder reportes: la deduplicación de
        // `valorant_match_reports` es `match_id + puuid` y el PUID se
        // conserva intacto.
        if (historial.length === 0 && usuario.puuid) {
          const historialRefrescado = await this.refrescarIdentidadValorant(usuario, context);
          historial.push(...historialRefrescado);
        }

        // Más recientes primero: si entra el límite por ciclo, se publican
        // los partidos más recientes (el excedente se difiere al próximo ciclo).
        historial.sort((a, b) => b.gameCreation - a.gameCreation);

        // ── PUID efectivo (consistencia con el jugador vinculado) ──
        // Si la vinculación best-effort (API caída durante `/vincular`) guardó
        // la cuenta SIN `valorant_puuid`, se resuelve por name+TAG con la
        // primera partida y se hace backfill, para que la deduplicación
        // (match_id + puuid) y los reportes coincidan con el jugador vinculado.
        let puuid = usuario.puuid;
        if (!puuid) {
          puuid = historial.find((m) => m.player.puuid)?.player.puuid ?? '';
          if (puuid) {
            await context.database
              .setValorantPuuid(usuario.discordId, puuid)
              .catch((error: unknown) =>
                logger.warn('[valorant] No se pudo guardar el PUID de VALORANT (backfill)', {
                  discordId: usuario.discordId,
                  error,
                }),
              );
            logger.info('[valorant] PUID de VALORANT resuelto y backilleado', {
              discordId: usuario.discordId,
              puuid,
            });
          }
        }
        if (!puuid) {
          logger.debug('[valorant] Cuenta sin PUID resolvible; se omite el ciclo', {
            discordId: usuario.discordId,
          });
          continue;
        }

        // ── Semilla inicial / anti-backfill ──
        // Primer ciclo del jugador (sin estado previo en valorant_match_reports):
        // se marca su historial reciente como VISTO (status `baseline`) sin
        // publicar reportes ni abrir hilos retroactivos en cronicas-valorant.
        // Solo se publican partidas realmente nuevas posteriores a la semilla.
        // (Al no existir estado previo no hay "último timestamp conocido" que
        // la semilla pueda pisar; el rango sembrado se loguea para auditoría.)
        const tieneEstadoPrevio = await context.database.hasValorantMatchReports(
          puuid,
        );
        if (!tieneEstadoPrevio) {
          await this.seedHistorial(usuario, historial, context, puuid);
          continue;
        }

        // ── Ciclo normal: solo partidas realmente nuevas ──
        // Deduplicación POR JUGADOR: clave del tick (match_id, discord_id) y
        // clave persistente (match_id, puuid). Varios miembros en la MISMA
        // partida (premade) reciben cada uno su propio embed.
        let publicados = 0;
        let diferidos = 0;
        for (const partida of historial) {
          const matchId = partida.matchId;
          const clave = claveDedupPorJugador(matchId, usuario.discordId);

          // Saltar si ESTE jugador ya procesó esta partida en este tick.
          if (processedMatches.has(clave)) continue;

          // Verificar si ya existe en la base de datos (clave match_id + puuid:
          // cada miembro del premade tiene su propia fila).
          const existing = await context.database.getValorantMatchReport(matchId, puuid);

          if (existing && existing.status !== 'pending') {
            processedMatches.add(clave);
            // Diagnóstico: partida ya reportada/ignorada/línea base para ESTE
            // jugador (dedup match_id + puuid); los demás miembros del premade
            // se procesan con su propia clave.
            logger.debug('[valorant] Partida omitida (ya registrada: match_id + puuid)', {
              matchId,
              puuid,
              discordId: usuario.discordId,
            });
            continue;
          }

          const esNueva = existing === null;

          // ── Control de ráfagas: máx. N reportes NUEVOS por jugador/ciclo ──
          if (esNueva && publicados >= MAX_REPORTES_POR_CICLO_JUGADOR) {
            // El excedente NO se registra: queda pendiente y se publicará en
            // el próximo ciclo (dispersión temporal). Las partidas que salgan
            // de la ventana de historial dejarán de publicarse de forma natural.
            diferidos += 1;
            continue;
          }

          // El historial de HenrikDev ya trae la partida completa: el jugador
          // objetivo viene mapeado en `partida.player` (sin segunda llamada).
          const reporte: ValorantMatchStats = {
            ...this.statsDePartida(usuario, partida, puuid),
            status: 'pending' as ValorantMatchReportStatus,
            payloadJson: null,
            createdAt: new Date().toISOString(),
            sentAt: null,
            attempts: 0,
            lastError: null,
          };

          if (esNueva) {
            const inserted = await context.database.insertValorantMatchReport(reporte);
            if (!inserted) {
              // Otra pasada ya la registró (carrera): omitir este ciclo sin
              // publicar un embed duplicado.
              processedMatches.add(clave);
              continue;
            }
          }
          // Si `existing.status === 'pending'`: el embed de un ciclo anterior
          // falló (error/429/canal caído) → se REINTENTA la publicación sin
          // volver a insertar (el registro ya existe; attempts/last_error se
          // actualizan en cada intento).

          // Publicar el reporte (texto en reportes-valorant + foro curado).
          // La partida NO se marca procesada hasta un envío exitoso: un fallo
          // deja el registro `pending` y se reintenta en el próximo ciclo.
          const publicado = await this.publicarReporte(reporte, partida, context);
          if (publicado) {
            processedMatches.add(clave);
            publicados += 1;
            logger.info('[valorant] Partida procesada', {
              matchId,
              discordId: usuario.discordId,
              map: partida.map,
              agent: partida.player.agent,
              result: partida.player.won ? 'victoria' : 'derrota',
            });
            // Control de ráfagas en Discord: espaciar publicaciones consecutivas.
            await sleep(PUBLICATION_PAUSE_MS);
          } else {
            logger.debug(
              '[valorant] Embed no publicado; la partida queda pendiente (se reintentará en el próximo ciclo)',
              { matchId, puuid, discordId: usuario.discordId },
            );
          }
        }

        if (diferidos > 0) {
          logger.debug(
            '[valorant] Límite por ciclo alcanzado; partidas diferidas al siguiente ciclo',
            { discordId: usuario.discordId, diferidos },
          );
        }
      } catch (error) {
        logger.error('Error procesando historial de Valorant', {
          discordId: usuario.discordId,
          error,
        });
      }
    }
  }

  /**
   * Auto-refresco del Riot ID de VALORANT tras un cambio de nick: si el
   * historial por name+TAG salió vacío y la cuenta tiene PUID, resuelve la
   * identidad vigente vía HenrikDev `by-puuid/account` (el PUID es estable),
   * persiste `valorant_riot_id` (NUNCA toca los campos de LoL) y reintenta el
   * historial con el nuevo name+TAG (`fresh`, para saltarse la caché de la
   * consulta fallida). Los reportes no se pierden: la deduplicación es
   * `match_id + puuid` y el PUID se conserva.
   *
   * Devuelve el historial reintentado (vacío si la identidad no cambió, la
   * cuenta ya no existe o la API falló: el llamador continúa el ciclo con el
   * historial original sin ERROR ruidoso).
   */
  private async refrescarIdentidadValorant(
    usuario: ValorantCuentaPoller,
    context: BotContext,
  ): Promise<ValorantMatch[]> {
    try {
      // Identificador guardado que NO es un UUID válido (p. ej. un PUUID largo
      // de LoL heredado por un backfill): HenrikDev respondería 400
      // `Invalid UUID/PUUID` (code 43) en `by-puuid/account` en CADA ciclo.
      // Se omite esa llamada y se resuelve la identidad por name+TAG.
      if (!isUuidV4OrStandard(usuario.puuid)) {
        return await this.refrescarIdentidadPorNombreTag(usuario, context);
      }

      const cuenta = await context.valorant.getAccountByPuuid(usuario.puuid);
      if (!cuenta || !cuenta.gameName || !cuenta.tagLine) return [];
      const nuevoRiotId = `${cuenta.gameName}#${cuenta.tagLine}`;
      // Comparación NFC: un nick con caracteres compuestos (`R4phツ`) puede
      // llegar en NFD desde la API y desde la BD; sin normalizar, un mismo
      // Riot ID parecía «distinto» y refrescaba en vano.
      const mismoRiotId =
        nuevoRiotId.trim().normalize('NFC').toLowerCase() ===
        usuario.riotId.trim().normalize('NFC').toLowerCase();
      if (mismoRiotId) {
        // Misma identidad: el historial vacío es legítimo (sin partidas
        // recientes); no se refresca nada.
        return [];
      }
      await context.database.updateValorantRiotId(usuario.discordId, nuevoRiotId);
      logger.info('[valorant] Riot ID refrescado tras cambio de nick (resuelto por PUID)', {
        discordId: usuario.discordId,
        anterior: usuario.riotId,
        nuevo: nuevoRiotId,
        puuid: usuario.puuid,
      });
      // La identidad vigente queda en memoria para que los reportes del ciclo
      // usen el name+TAG nuevo (statsDePartida los copia al reporte).
      usuario.gameName = cuenta.gameName;
      usuario.tagLine = cuenta.tagLine;
      usuario.riotId = nuevoRiotId;
      return await context.valorant.getMatchHistory(
        cuenta.gameName,
        cuenta.tagLine,
        this.options.historyCount,
        usuario.puuid,
        true,
      );
    } catch (error) {
      // 400 `Invalid UUID/PUUID` (code 43): error PERMANENTE con el
      // identificador guardado; log throttled (WARN cada 30 min, DEBUG el
      // resto) para no inundar los logs de Render en cada ciclo.
      if (esErrorUuidInvalido(error)) {
        advertenciaThrottled(
          `uuid-invalido:refresco:${usuario.discordId}`,
          '[valorant] Refresco por PUID descartado (400 Invalid UUID/PUUID); se continúa el ciclo',
          { discordId: usuario.discordId, puuid: usuario.puuid.slice(0, 64), code: error.code },
        );
        return [];
      }
      logger.warn('[valorant] Falló el refresco del Riot ID de VALORANT por PUID; se continúa el ciclo', {
        discordId: usuario.discordId,
        error,
      });
      return [];
    }
  }

  /**
   * Fallback del worker cuando el PUID guardado NO es un UUID válido (o la
   * consulta por PUID no resuelve identidad): resuelve la cuenta vigente por
   * `gameName`/`tagLine` (`getAccountByRiotId`), hace backfill del PUID real
   * de VALORANT (SOLO campos de VALORANT; los de LoL no se tocan) y reintenta
   * el historial con la identidad resuelta. Si la cuenta no existe (404) u
   * HenrikDev no trae PUID válido, el ciclo de ESTA cuenta se omite con un
   * aviso throttled (sin WARN repetitivo en cada tick). Nunca lanza.
   */
  private async refrescarIdentidadPorNombreTag(
    usuario: ValorantCuentaPoller,
    context: BotContext,
  ): Promise<ValorantMatch[]> {
    const cuenta = await context.valorant.getAccountByRiotId(usuario.gameName, usuario.tagLine);
    if (!cuenta?.puuid || !isUuidV4OrStandard(cuenta.puuid)) {
      // Sin cuenta de VALORANT resolvible por name+TAG (o con PUID inválido):
      // omitir el ciclo de esta cuenta con un aviso throttled.
      advertenciaThrottled(
        `valorant:identidad:${usuario.discordId}`,
        '[valorant] No se pudo resolver la identidad de VALORANT (identificador guardado inválido y sin cuenta por name+TAG); se omite el ciclo',
        { discordId: usuario.discordId, riotId: usuario.riotId },
      );
      return [];
    }

    // Backfill del PUID real de VALORANT: los siguientes ciclos consultan por
    // PUID y la deduplicación (match_id + puuid) queda consistente.
    if (cuenta.puuid !== usuario.puuid) {
      await context.database
        .setValorantPuuid(usuario.discordId, cuenta.puuid)
        .catch((error: unknown) =>
          logger.warn('[valorant] No se pudo guardar el PUID de VALORANT (fallback name+TAG)', {
            discordId: usuario.discordId,
            error,
          }),
        );
      logger.info('[valorant] PUID de VALORANT backilleado desde name+TAG (identificador guardado inválido)', {
        discordId: usuario.discordId,
        anterior: usuario.puuid.slice(0, 64),
        nuevo: cuenta.puuid,
      });
      usuario.puuid = cuenta.puuid;
    }

    // Nick vigente distinto del guardado: se persiste (solo campos de
    // VALORANT) para que los reportes del ciclo usen la identidad actual.
    const nuevoRiotId = `${cuenta.gameName}#${cuenta.tagLine}`;
    const mismoRiotId =
      nuevoRiotId.trim().normalize('NFC').toLowerCase() ===
      usuario.riotId.trim().normalize('NFC').toLowerCase();
    if (!mismoRiotId) {
      await context.database.updateValorantRiotId(usuario.discordId, nuevoRiotId);
      logger.info('[valorant] Riot ID refrescado tras cambio de nick (fallback name+TAG)', {
        discordId: usuario.discordId,
        anterior: usuario.riotId,
        nuevo: nuevoRiotId,
      });
      usuario.gameName = cuenta.gameName;
      usuario.tagLine = cuenta.tagLine;
      usuario.riotId = nuevoRiotId;
    }

    return await context.valorant.getMatchHistory(
      cuenta.gameName,
      cuenta.tagLine,
      this.options.historyCount,
      cuenta.puuid,
      true,
    );
  }

  /**
   * Estadísticas comunes de una partida para el reporte (status/payload los
   * decide el llamador: `pending` + publicación para partidas nuevas;
   * `baseline` para la semilla inicial).
   */
  private statsDePartida(
    usuario: ValorantCuentaPoller,
    partida: ValorantMatch,
    /** PUID efectivo del poller (resuelto/backilleado si hizo falta). */
    puuid: string,
  ): Omit<
    ValorantMatchStats,
    'status' | 'payloadJson' | 'createdAt' | 'sentAt' | 'attempts' | 'lastError'
  > {
    const jugador = partida.player;
    return {
      puuid,
      discordId: usuario.discordId,
      gameName: usuario.gameName,
      tagLine: usuario.tagLine,
      matchId: partida.matchId,
      map: partida.map,
      mode: partida.gameMode,
      teamId: jugador.teamId,
      won: jugador.won,
      // Empate (rondas empatadas): se persiste como win = 2 y se publica
      // como "Empate" en reporte y crónica.
      draw: jugador.draw === true,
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
    };
  }

  /**
   * Semilla inicial / anti-backfill: en el primer ciclo de un jugador (sin
   * estado previo en `valorant_match_reports`) marca su historial reciente
   * como VISTO con status `baseline` — SIN publicar reportes ni abrir hilos
   * retroactivos en `cronicas-valorant`. Solo se publican partidas realmente
   * nuevas posteriores a la semilla.
   */
  private async seedHistorial(
    usuario: ValorantCuentaPoller,
    historial: ValorantMatch[],
    context: BotContext,
    puuid: string,
  ): Promise<void> {
    if (historial.length === 0) return; // nada que sembrar
    let sembrados = 0;
    for (const partida of historial) {
      const inserted = await context.database.insertValorantMatchReport({
        ...this.statsDePartida(usuario, partida, puuid),
        status: 'baseline',
        payloadJson: null,
      });
      if (inserted) sembrados += 1;
    }
    // Rango de timestamps sembrado (auditoría: la semilla solo marca como
    // vistos los partidos ya jugados en la ventana consultada).
    const timestamps = historial.map((partida) => partida.gameCreation);
    logger.info('[valorant] Semilla: historial reciente marcado como visto (sin publicar reportes)', {
      discordId: usuario.discordId,
      partidas: sembrados,
      desde: timestamps.length > 0 ? new Date(Math.min(...timestamps)).toISOString() : null,
      hasta: timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : null,
    });
  }

  /**
   * Curaduría de `cronicas-valorant` (alineada con `cronicas-grieta` de LoL:
   * solo las partidas destacadas merecen hilo en el foro). Criterios (basta
   * uno):
   *
   * - **Match MVP**: score de combate más alto de la partida (`partida.esMvp`,
   *   calculado sobre `players.all_players` de HenrikDev).
   * - **K/D/A o ACS sobresalientes**: ≥ 20 kills, o ACS ≥ 250, o ≥ 15 kills
   *   con KDA ≥ 3.
   * - **Victoria con ventaja clara**: victoria con ≥ 5 rondas de diferencia.
   *
   * Las DERROTAS y los EMPATES NO se bloquean por defecto: califican por MVP
   * o rendimiento alto (el criterio de ventaja clara solo suma victorias). El
   * título y el resumen de la tarjeta siempre reflejan el resultado real
   * (Victoria/Derrota/Empate); la etiqueta RACHA solo aplica a victorias.
   */
  private esPartidaDestacada(reporte: ValorantMatchStats, partida: any): boolean {
    if (partida.esMvp === true) return true;
    if (reporte.kills >= 20) return true;
    if (reporte.acs >= 250) return true;
    const kda = reporte.deaths === 0 ? reporte.kills : reporte.kills / reporte.deaths;
    if (reporte.kills >= 15 && kda >= 3) return true;
    const margenRondas = (partida.roundsWon ?? 0) - (partida.roundsLost ?? 0);
    if (reporte.won && margenRondas >= 5) return true;
    return false;
  }

  /**
   * Publica un reporte de Valorant en el canal configurado (texto + foro de
   * crónicas si es destacada). Devuelve true SOLO si el embed se envió y el
   * reporte quedó marcado como `sent`: el worker usa ese booleano para no
   * marcar la partida como procesada antes de tiempo (un fallo deja el
   * registro `pending` y se reintenta en el próximo ciclo). Nunca lanza: los
   * errores de envío se marcan como fallidos (attempts + last_error).
   */
  private async publicarReporte(
    reporte: ValorantMatchStats,
    partida: any,
    context: BotContext,
  ): Promise<boolean> {
    // Obtener el canal de reportes
    const channelId = await this.obtenerCanalReportes(context);
    if (!channelId) {
      logger.warn('[valorant] No se encontró canal de reportes configurado');
      return false;
    }

    try {
      const channel = await context.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) {
        logger.warn('[valorant] El canal de reportes no existe o no admite mensajes', {
          channelId,
        });
        return false;
      }

      // Crear el embed del reporte
      const embed = await this.crearEmbedReporte(reporte, partida);

      // Publicar SIN menciones @everyone/@here (anti-spam de la subcomunidad).
      await channel.send({
        content: `Partida de Valorant de ${reporte.gameName}#${reporte.tagLine}`,
        embeds: [embed],
        allowedMentions: { parse: [] }, // SIN menciones
      });

      // Tarjeta del foro de crónicas (`cronicas-valorant`): SOLO partidas
      // destacadas (curaduría alineada con `cronicas-grieta`); también sin
      // menciones. Las partidas normales quedan solo en reportes-valorant.
      if (this.esPartidaDestacada(reporte, partida)) {
        await this.publicarTarjetaForo(reporte, partida, context);
      }

      // Marcar como enviado
      await context.database.markValorantMatchReportSent(
        reporte.matchId,
        reporte.puuid,
      );

      logger.info('[valorant] Reporte publicado', {
        matchId: reporte.matchId,
        channelId,
      });
      return true;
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
      return false;
    }
  }

  /**
   * Crea el embed visual enriquecido del reporte de Valorant (igualando la
   * calidad visual de LoL):
   *
   * - Color lateral DINÁMICO según el resultado: verde victoria, rojo derrota
   *   y ámbar empate (`colorEmbedResultado`).
   * - `setThumbnail` con el retrato oficial del agente (`displayIcon` de
   *   valorant-api.com, cacheado 24 h en memoria; sin retrato si no viene).
   * - Línea breve de crónica/comentario contextual determinista (resultado +
   *   marcador + ACS por ronda + KDA, con destaque de MVP).
   * - K/D/A con ratio, ACS real POR RONDA (corregido: `stats.score / rondas`),
   *   rondas `13 - 9` y stats extra SOLO cuando HenrikDev las envía
   *   (`Primeras sangres`, `Plantadas / Desactivadas`).
   * - Footer `HenrikDev · valorant-api.com`.
   */
  private async crearEmbedReporte(
    reporte: ValorantMatchStats,
    partida: any,
  ): Promise<EmbedBuilder> {
    // Resultado en TRES estados mostrado UNA sola vez (sin duplicar el
    // estado): el empate tiene prioridad; el marcador viaja en `Rondas`.
    const empate = reporte.draw === true;
    const resultado = empate ? '⚪ Empate' : reporte.won ? '🟢 Victoria' : '🔴 Derrota';
    const kda = formatearKdaValorant(reporte.kills, reporte.deaths);
    const mapa = partida.map || 'Desconocido';
    const modo = partida.gameMode || 'Desconocido';
    // Rondas por equipo desde `teams.red/blue` de HenrikDev (rounds_won/lost
    // del equipo del jugador); 0 si la partida no las trae.
    const rondasGanadas = partida.roundsWon ?? 0;
    const rondasPerdidas = partida.roundsLost ?? 0;

    // Retrato oficial del agente (valorant-api.com, caché 24 h en memoria);
    // null si el catálogo falla o el agente no lo trae → embed sin thumbnail.
    const iconoAgente = await getValorantAgentDisplayIcon(reporte.agent);

    // Línea de crónica contextual (determinista, con los datos reales).
    const lineaCronica = lineaCronicaValorant({
      won: reporte.won,
      draw: empate,
      agent: reporte.agent,
      map: mapa,
      roundsWon: rondasGanadas,
      roundsLost: rondasPerdidas,
      acs: reporte.acs,
      kills: reporte.kills,
      deaths: reporte.deaths,
      assists: reporte.assists,
      esMvp: partida.esMvp === true,
    });

    const embed = new EmbedBuilder()
      .setColor(colorEmbedResultado({ won: reporte.won, draw: empate }))
      .setTitle(`🎯 Reporte de Valorant - ${mapa}`)
      .setDescription(`**${resultado}** · ${mapa} (${modo})\n\n${lineaCronica}`)
      .addFields(
        { name: '🕵️ Agente', value: reporte.agent, inline: true },
        {
          name: '📊 K/D/A',
          value: `${reporte.kills}/${reporte.deaths}/${reporte.assists} (${kda})`,
          inline: true,
        },
        { name: '🎯 ACS / ronda', value: `**${reporte.acs}**`, inline: true },
        { name: '🗺️ Rondas', value: `**${rondasGanadas} - ${rondasPerdidas}**`, inline: true },
        // Stats extra: solo cuando HenrikDev las envía (primeras sangres y
        // plantadas/desactivadas); sin datos no se añade ningún campo.
        ...camposExtrasValorant({
          primerasSangres: partida.player?.primerasSangres ?? null,
          plantadas: partida.player?.plantadas ?? null,
          desactivadas: partida.player?.desactivadas ?? null,
        }),
      )
      .setFooter({ text: 'HenrikDev · valorant-api.com' })
      .setTimestamp();

    if (iconoAgente) embed.setThumbnail(iconoAgente);
    return embed;
  }

  /**
   * Publica la tarjeta del reporte como post del foro `cronicas-valorant`
   * (`bot_channels` → `valorant_forum`, espejo de `cronicas-grieta`). Solo
   * partidas destacadas (ver `esPartidaDestacada`) y SIEMPRE con
   * `allowedMentions: { parse: [] }`: sin @everyone/@here ni pings.
   *
   * Imagen de la tarjeta: portada de crónica de VALORANT generada a medida
   * (`valorantChronicleImageService`, identidad propia separada de LoL) con
   * respaldo en el arte oficial del agente de HenrikDev. RESILIENCIA SIN
   * CUADROS VACÍOS: si ninguna de las dos fuentes produce una imagen
   * válida, NO se abre hilo (el aviso normal queda en `#reportes-valorant`
   * sin menciones). Nunca lanza: si el foro no está configurado o falla, el
   * reporte de texto ya quedó publicado y el fallo solo se loguea.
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

      // ── Etiqueta de destaque: MVP / RACHA / DESTACADA ──
      // La racha SOLO aplica a victorias reales (nunca "RACHA" sobre una
      // derrota o un empate): cuenta victorias consecutivas previas en
      // `valorant_match_reports` + la partida actual. MVP (score de combate
      // más alto de la partida) tiene prioridad sobre la racha.
      const empate = reporte.draw === true;
      const rachaActiva = reporte.won && !empate;
      const rachaPrevias = await context.database
        .valorantWinStreakBefore(reporte.puuid, reporte.playedAt)
        .catch(() => 0);
      const rachaTotal = rachaPrevias + 1; // incluye la partida actual
      const esMvp = partida.esMvp === true;
      const etiqueta = esMvp
        ? '🌟 MVP'
        : rachaActiva && rachaTotal >= 2
          ? `🔥 RACHA x${rachaTotal}`
          : '🎯 DESTACADA';

      // ── Imagen de crónica de VALORANT (identidad propia, separada de LoL) ──
      // Dirección de arte con Gemini (SOLO texto, con la descripción oficial
      // del agente de valorant-api.com) + renderizado EXCLUSIVO con Cloudflare
      // Workers AI (flux-2-dev principal, phoenix-1.0 con negative_prompt como
      // fallback) + subida a Cloudinary (`ligoleyen/valorant`). Solo se genera
      // para partidas destacadas (esta puerta ya viene filtrada por
      // `esPartidaDestacada`).
      const imagenGenerada = await renderValorantChronicleImage({
        riotId: `${reporte.gameName}#${reporte.tagLine}`,
        agent: reporte.agent,
        map: partida.map || 'Desconocido',
        won: reporte.won,
        // Arte oficial de HenrikDev (`assets.agent.full`); si no viene, el
        // renderizador cae al displayIcon del catálogo de valorant-api.com.
        agentArtUrl: partida.agentArtUrl ?? null,
      });

      // Resiliencia sin cuadros vacíos: sin imagen generada se usa como
      // respaldo el arte oficial del agente (HenrikDev); si tampoco hay
      // imagen válida, NO se abre hilo (el aviso normal queda en
      // `#reportes-valorant` sin menciones).
      const arteAgente =
        typeof partida.playerImageUrl === 'string' &&
        partida.playerImageUrl.startsWith('https://')
          ? partida.playerImageUrl
          : null;
      const imageUrl = imagenGenerada ?? arteAgente;
      if (!imageUrl) {
        logger.error(
          '[valorant] Sin imagen de crónica disponible (generación + arte de agente fallaron): hilo del foro NO abierto; el aviso normal queda en reportes-valorant',
          { matchId: reporte.matchId },
        );
        return;
      }

      // Resultado real de la partida: título y resumen coinciden siempre
      // (Victoria/Derrota/Empate — nunca una etiqueta de racha sobre derrota).
      const resultado = empate ? 'Empate' : reporte.won ? 'Victoria' : 'Derrota';
      const mapa = partida.map || 'Desconocido';
      const modo = partida.gameMode || 'Desconocido';
      const kda =
        reporte.deaths === 0
          ? String(reporte.kills)
          : (reporte.kills / reporte.deaths).toFixed(2);
      const rondasGanadas = partida.roundsWon ?? 0;
      const rondasPerdidas = partida.roundsLost ?? 0;
      const dano = typeof partida.player?.damage === 'number' ? partida.player.damage : null;
      const motivo = esMvp
        ? 'Score de combate más alto de la partida.'
        : rachaActiva && rachaTotal >= 2
          ? `${rachaTotal} victorias seguidas.`
          : `Estadísticas sobresalientes: ${reporte.kills}/${reporte.deaths}/${reporte.assists} (ACS ${reporte.acs}).`;

      const result = await publishCardToForumGallery(context.client, forumConfig.channelId, {
        name: `${etiqueta} · ${reporte.gameName}#${reporte.tagLine} · ${mapa} · ${resultado}`,
        text: `**${reporte.gameName}#${reporte.tagLine}** — ${resultado} en ${mapa} (${modo}). ${motivo}`,
        imageUrl,
        color: VALORANT_COLORS.brand,
        tag: null,
        fields: [
          { name: '🕵️ Agente', value: reporte.agent, inline: true },
          { name: '📊 K/D/A', value: `${reporte.kills}/${reporte.deaths}/${reporte.assists} (${kda})`, inline: true },
          { name: '🎯 ACS / ronda', value: `**${reporte.acs}**`, inline: true },
          {
            name: '🗺️ Rondas · Daño',
            value: `${rondasGanadas} - ${rondasPerdidas}${dano !== null ? ` · ${dano} daño` : ''}`,
            inline: true,
          },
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
