import type { GuildMember } from 'discord.js';
import { buildVincularJuegoButtons } from '../services/vincularDmService.js';
import { logger } from './logger.js';

/**
 * PLANTILLA UNIFICADA de DM de vinculación: la usan AMBOS flujos — el
 * recordatorio de bienvenida (`guildMemberAdd` → `sendLinkReminderDM`) y la
 * invitación personalizada de `/sin-vincular` (`sendPersonalInviteDM`) — para
 * que ambos expliquen exactamente lo mismo:
 *
 * - Las formas de vincular con `/vincular Nombre#TAG`: **LoL (Principal)**,
 *   **LoL (Secundaria)**, **VALORANT** o **Ambos (LoL Principal + VALORANT)**.
 * - Quien tenga **cuentas distintas** para cada juego puede vincular cada una
 *   por separado (`juego: LoL (Principal)` y `juego: VALORANT`): ninguna
 *   sobrescribe a la otra.
 * - Los botones interactivos **LoL / VALORANT / Ambos** (modal de Riot ID vía
 *   `vincularDmService`, conectado a `AccountService`) y responder al DM con
 *   el Riot ID en formato `Nombre#TAG`.
 *
 * `displayName` personaliza el saludo (null = saludo genérico de bienvenida).
 * El texto NO contiene menciones crudas; los envíos se hacen además con
 * `allowedMentions: { parse: [] }` por seguridad.
 */
export function buildLinkReminderText(displayName: string | null = null): string {
  const saludo = displayName
    ? `¡Hola ${displayName}! 👋 Bienvenido/ida al servidor.`
    : '👋 ¡Hola! Bienvenido/ida al servidor.';
  return [
    saludo,
    '',
    'Para desbloquear todo el acceso necesitas vincular tu cuenta de Riot.',
    'Usa `/vincular Nombre#TAG` con la opción `juego`:',
    '',
    '🎮 **LoL (Principal)** — vincula tu cuenta principal de League of Legends.',
    '🎮 **LoL (Secundaria)** — vincula una SEGUNDA cuenta de LoL (tu Principal no se toca).',
    '🎯 **VALORANT** — vincula únicamente tu cuenta de VALORANT.',
    '🎮🎯 **Ambos (LoL Principal + VALORANT)** — la misma cuenta rige para los dos juegos.',
    '',
    '🔀 ¿Tienes cuentas distintas para cada juego? Vincula cada una por',
    'separado (`juego: LoL (Principal)` y `juego: VALORANT`): ninguna sobrescribe',
    'a la otra y ambas siguen funcionando con sus propios reportes.',
    '',
    '🔘 Pulsa el botón de tu juego (LoL / VALORANT / Ambos) y completa el',
    'formulario con tu Riot ID.',
    '📩 ¿Más rápido? Responde a este mensaje con tu Riot ID (`Nombre#TAG`,',
    'por ejemplo `Faker#KR1`) y lo vincularé a League of Legends; para',
    'VALORANT o ambos juegos usa los botones o `/vincular`.',
  ].join('\n');
}

/**
 * Recordatorio genérico de bienvenida (flujo `guildMemberAdd`): misma
 * plantilla unificada que la invitación de `/sin-vincular`, sin nombre.
 */
export const DM_LINK_REMINDER = buildLinkReminderText(null);

/** Aviso breve cuando un DM no tiene el formato de Riot ID (recuerda los botones y /vincular). */
export const DM_FORMAT_HINT = [
  'Ese mensaje no parece un Riot ID válido.',
  '',
  'Envíamelo en el formato `Nombre#TAG` (por ejemplo: `Faker#KR1`),',
  'pulsa el botón de tu juego (LoL / VALORANT / Ambos) o usa el comando',
  '`/vincular Nombre#TAG` dentro del servidor.',
].join('\n');

/**
 * Envía por DM el recordatorio de vinculación a un miembro (plantilla
 * unificada `DM_LINK_REMINDER`). Lleva los botones LoL/VALORANT/Ambos (modal
 * de Riot ID vía `vincularDmService`).
 * Devuelve true si el DM se envió; false si el usuario lo tiene cerrado
 * (Discord error 50007, «Cannot send messages to this user») o falla por
 * cualquier otro motivo. Nunca lanza.
 */
export async function sendLinkReminderDM(miembro: GuildMember): Promise<boolean> {
  try {
    const dm = await miembro.createDM();
    await dm.send({
      content: DM_LINK_REMINDER,
      components: buildVincularJuegoButtons(),
      // Sin @everyone/@here ni pings: el DM es informativo (la interacción
      // viven los botones; el texto no contiene menciones crudas).
      allowedMentions: { parse: [] },
    });
    return true;
  } catch (error) {
    // DMs cerrados (50007 «Cannot send messages to this user») y cualquier
    // otro fallo: WARN + false, nunca se lanza.
    const code = (error as { code?: number } | null)?.code;
    logger.warn('No se pudo enviar el DM de vinculación', {
      userId: miembro.id,
      code,
      error,
    });
    return false;
  }
}

/**
 * Invitación personalizada de `/sin-vincular`: la MISMA plantilla unificada
 * que el recordatorio de bienvenida (`buildLinkReminderText`), personalizada
 * con el nombre del miembro.
 */
export function buildPersonalInviteText(displayName: string): string {
  return buildLinkReminderText(displayName);
}

/**
 * Extrae los segundos de espera de un error de rate limit de Discord
 * (REST 429 con `retryAfter`, o errores de gateway tipo GatewayRateLimitError).
 * Devuelve null si el error no parece un rate limit.
 */
export function extractRateLimitWaitSeconds(error: unknown): number | null {
  if (error === null || typeof error !== 'object') return null;
  const err = error as {
    name?: string;
    code?: number;
    status?: number;
    retryAfter?: number;
  };
  if (typeof err.retryAfter === 'number' && Number.isFinite(err.retryAfter) && err.retryAfter > 0) {
    return Math.max(1, Math.ceil(err.retryAfter));
  }
  if (err.code === 429 || err.status === 429) return 1;
  if (typeof err.name === 'string' && err.name.includes('RateLimit')) return 1;
  return null;
}

/**
 * Envía la invitación personalizada por DM. Devuelve true si se envió; false si
 * el usuario lo tiene cerrado (error 50007) o falla por cualquier otro motivo.
 * Los rate limits de Discord (429/retryAfter) se propagan para que el llamador
 * pueda pausar los envíos y reintentar más tarde.
 */
export async function sendPersonalInviteDM(miembro: GuildMember): Promise<boolean> {
  try {
    const dm = await miembro.createDM();
    await dm.send({
      content: buildPersonalInviteText(miembro.displayName),
      components: buildVincularJuegoButtons(),
      // Sin @everyone/@here ni pings (mismo criterio que sendLinkReminderDM).
      allowedMentions: { parse: [] },
    });
    return true;
  } catch (error) {
    // Los rate limits de Discord se propagan (el llamador pausa y reintenta);
    // DMs cerrados (50007 «Cannot send messages to this user») → false.
    if (extractRateLimitWaitSeconds(error) !== null) throw error;
    const code = (error as { code?: number } | null)?.code;
    logger.warn('No se pudo enviar la invitación por DM', {
      userId: miembro.id,
      code,
      error,
    });
    return false;
  }
}
