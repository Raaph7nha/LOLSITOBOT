import type { GuildMember } from 'discord.js';
import { logger } from './logger.js';

/** Recordatorio que se envía por DM para invitar a vincular la cuenta de Riot. */
export const DM_LINK_REMINDER = [
  '👋 ¡Hola! Bienvenido/ida al servidor.',
  '',
  'Para desbloquear todo el acceso necesitas vincular tu cuenta de Riot.',
  '',
  '📩 Responde a este mensaje con tu Riot ID en el formato `Nombre#TAG`',
  '(por ejemplo: `Faker#KR1`) y lo vincularé automáticamente por este chat.',
  '',
  'También puedes usar el comando `/vincular Nombre#TAG` en el servidor.',
].join('\n');

/** Aviso breve cuando un DM no tiene el formato de Riot ID. */
export const DM_FORMAT_HINT = [
  'Ese mensaje no parece un Riot ID válido.',
  '',
  'Envíamelo en el formato `Nombre#TAG` (por ejemplo: `Faker#KR1`),',
  'o usa el comando `/vincular Nombre#TAG` dentro del servidor.',
].join('\n');

/**
 * Envía por DM el recordatorio de vinculación a un miembro.
 * Devuelve true si el DM se envió; false si el usuario lo tiene cerrado
 * (Discord error 50007) o falla por cualquier otro motivo. Nunca lanza.
 */
export async function sendLinkReminderDM(miembro: GuildMember): Promise<boolean> {
  try {
    const dm = await miembro.createDM();
    await dm.send(DM_LINK_REMINDER);
    return true;
  } catch (error) {
    const code = (error as { code?: number } | null)?.code;
    logger.warn('No se pudo enviar el DM de vinculación', {
      userId: miembro.id,
      code,
      error,
    });
    return false;
  }
}

/** Invitación personalizada (la usa /sin-vincular); menciona al usuario por su nombre. */
export function buildPersonalInviteText(displayName: string): string {
  return [
    `¡Hola ${displayName}! 👋`,
    '',
    'Necesitas vincular tu cuenta de League of Legends para participar en los rankings,',
    'recibir alertas de equipo y desbloquear el resto del servidor.',
    '',
    '📩 Solo tienes que **responder a este chat privado** con tu Riot ID:',
    '• `Nombre#TAG` (por ejemplo: `Faker#KR1`)',
    '• o con espacios, como `KtadorDKalista#x ZOE`.',
    '',
    'En cuanto lo envíes, tu cuenta quedará vinculada automáticamente. 🎮',
  ].join('\n');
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
    await dm.send(buildPersonalInviteText(miembro.displayName));
    return true;
  } catch (error) {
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
