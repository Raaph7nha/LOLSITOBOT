import type { GuildMember } from 'discord.js';
import { logger } from './logger.js';

/**
 * Asegura que el miembro tenga el rol de verificado. Tolera fallos de
 * jerarquía o permisos (no lanza). Devuelve true si el rol quedó asignado
 * o ya lo tenía; false si no se pudo asignar.
 */
export async function ensureVerifiedRole(
  miembro: GuildMember,
  roleId: string | null,
  motivo: string,
): Promise<boolean> {
  if (!roleId) return true;
  try {
    if (!miembro.roles.cache.has(roleId)) {
      await miembro.roles.add(roleId, motivo);
    }
    return true;
  } catch (error) {
    logger.warn('No se pudo asignar el rol de verificado', {
      userId: miembro.id,
      guildId: miembro.guild.id,
      roleId,
      error,
    });
    return false;
  }
}
