import { logger } from './logger.js';

/**
 * Cooldown por defecto de los avisos throttled (30 minutos): una cuenta con
 * un identificador incompatible (p. ej. un PUUID de LoL heredado en un campo
 * de VALORANT) falla en CADA ciclo del worker; sin throttle, Render se inundaría
 * de WARN idénticos. Tras el cooldown el aviso vuelve a subir a WARN para que
 * el problema siga siendo visible periódicamente.
 */
export const THROTTLE_WARN_MS = 30 * 60 * 1000;

/** Última vez que se emitió WARN por clave (`clave → epoch ms`). */
const ultimosAvisos = new Map<string, number>();

/**
 * Aviso throttled POR CLAVE: la primera aparición (y cada una tras el
 * cooldown) se loguea como WARN; las repeticiones dentro del cooldown caen a
 * DEBUG. Así un fallo permanente por cuenta no inunda los logs de producción
 * pero sigue dejándose rastro.
 */
export function advertenciaThrottled(
  clave: string,
  mensaje: string,
  datos: Record<string, unknown> = {},
  cooldownMs: number = THROTTLE_WARN_MS,
): void {
  const ahora = Date.now();
  const ultimo = ultimosAvisos.get(clave) ?? 0;
  if (ahora - ultimo >= cooldownMs) {
    ultimosAvisos.set(clave, ahora);
    logger.warn(mensaje, datos);
  } else {
    logger.debug(mensaje, datos);
  }
}

/** Limpia el estado del throttle (solo para pruebas). */
export function limpiarThrottleLogs(): void {
  ultimosAvisos.clear();
}