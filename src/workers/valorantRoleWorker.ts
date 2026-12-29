import { syncValorantUserRoles } from '../services/valorant/valorantRoleService.js';
import type { BotContext } from '../types/bot.js';
import { logger } from '../utils/logger.js';

/**
 * Worker de roles automáticos de VALORANT (rango + agente más jugado):
 * sincronización PERIÓDICA POR LOTES ANTI-SATURACIÓN.
 *
 * - Cada `VALORANT_ROLE_SYNC_INTERVAL_MS` (default 25 min, dentro de la
 *   ventana 20–30 min) procesa un lote de `batchSize` cuentas (default 4,
 *   dentro de la ventana 3–5) ESPACIADAS ≥5 s entre sí.
 * - Solo toma miembros con `valorant_enabled = TRUE` cuya sincronización de
 *   rango o de agente AÚN NO EXISTE o está VENCIDA
 *   (`valorant_role_sync` + `VALORANT_ROLE_SYNC_EXPIRY_HOURS`, default 6 h):
 *   nunca re-consulta a todos en cada vuelta (marca de tiempo en BD).
 * - El backoff de 429 lo aplica `ValorantClient` (pausa ≥60 s + backoff
 *   exponencial con jitter); el espaciado por petición (≥2 s, capa gratuita
 *   de 30 req/min) ya lo serializa el propio cliente.
 * - Cada cuenta se sincroniza con la MISMA lógica de `/perfil` y de
 *   `/vincular` (`syncValorantUserRoles`): nunca lanza, y un fallo puntual
 *   queda pendiente para el siguiente ciclo (los timestamps no se marcan).
 */

/** Intervalo por defecto del worker: 25 minutos (ventana pedida: 20–30 min). */
export const DEFAULT_VALORANT_ROLE_SYNC_INTERVAL_MS = 25 * 60 * 1_000;

/** Tamaño de lote por defecto: 4 cuentas por ciclo (ventana pedida: 3–5). */
export const DEFAULT_VALORANT_ROLE_BATCH_SIZE = 4;

/** Pausa entre cuentas del mismo lote (anti-saturación de HenrikDev). */
const PAUSA_ENTRE_CUENTAS_MS = 5_000;

/** Pausa entre operaciones (no bloquea el event loop más de lo necesario). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Opciones del worker de roles de VALORANT. */
export interface ValorantRoleWorkerOptions {
  context: BotContext;
  /** Intervalo entre ciclos (ms); default 25 min. */
  intervalMs?: number;
  /** Cuentas procesadas por ciclo; default 4 (ventana 3–5). */
  batchSize?: number;
}

export class ValorantRoleWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(private readonly options: ValorantRoleWorkerOptions) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs ?? DEFAULT_VALORANT_ROLE_SYNC_INTERVAL_MS);
    this.timer.unref?.();
    logger.info('Worker de roles de VALORANT iniciado', {
      intervalMs: this.options.intervalMs ?? DEFAULT_VALORANT_ROLE_SYNC_INTERVAL_MS,
      batchSize: this.options.batchSize ?? DEFAULT_VALORANT_ROLE_BATCH_SIZE,
    });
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
      await this.processLote();
    } catch (error) {
      logger.error('Error en el worker de roles de VALORANT', { error });
    } finally {
      this.running = false;
    }
  }

  /** Procesa un lote pequeño de cuentas pendientes de sincronizar. */
  private async processLote(): Promise<void> {
    const { context } = this.options;
    const batchSize = this.options.batchSize ?? DEFAULT_VALORANT_ROLE_BATCH_SIZE;
    const vigenciaMs = context.config.valorantRoleSyncExpiryHours * 3_600_000;
    const vigenciaIso = new Date(Date.now() - vigenciaMs).toISOString();

    // Candidatos: `valorant_enabled = TRUE` sin sincronización o vencida,
    // primero los que nunca se han sincronizado y luego los más antiguos.
    const candidatos = await context.database.listValorantRoleSyncCandidates(
      batchSize,
      vigenciaIso,
    );
    if (candidatos.length === 0) {
      logger.debug('[valorant-roles] No hay cuentas pendientes de sincronizar');
      return;
    }

    logger.info('[valorant-roles] Sincronizando roles de VALORANT (lote)', {
      count: candidatos.length,
    });

    for (let indice = 0; indice < candidatos.length; indice += 1) {
      const discordId = candidatos[indice];
      if (!discordId) continue;
      // Espacia las cuentas del lote (≥5 s): HenrikDev capa gratuita 30 req/min.
      if (indice > 0) await sleep(PAUSA_ENTRE_CUENTAS_MS);

      try {
        const outcome = await syncValorantUserRoles(
          context,
          discordId,
          'Sincronización periódica de roles de VALORANT',
        );
        if (!outcome.ok) {
          logger.debug('[valorant-roles] Miembro omitido en este ciclo', {
            discordId,
            note: outcome.note,
          });
        } else if (outcome.rankRole || outcome.agentRole) {
          logger.info('[valorant-roles] Roles de VALORANT actualizados', {
            discordId,
            rankRole: outcome.rankRole,
            agentRole: outcome.agentRole,
          });
        }
      } catch (error) {
        // Un fallo puntual no detiene el lote ni marca timestamps: el miembro
        // seguirá pendiente en el próximo ciclo.
        logger.warn('[valorant-roles] Falló la sincronización de un miembro', {
          discordId,
          error,
        });
      }
    }
  }
}