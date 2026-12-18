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
export async function sendLinkReminderDM(member: GuildMember): Promise<boolean> {
  try {
    const dm = await member.createDM();
    await dm.send(DM_LINK_REMINDER);
    return true;
  } catch (error) {
    const code = (error as { code?: number } | null)?.code;
    logger.warn('No se pudo enviar el DM de vinculación', {
      userId: member.id,
      code,
      error,
    });
    return false;
  }
}
