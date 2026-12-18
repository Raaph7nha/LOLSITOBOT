import type { GuildMember } from 'discord.js';
import { logger } from './logger.js';

/**
 * Asegura que el miembro tenga el rol de verificado. Tolera fallos de
 * jerarquía o permisos (no lanza). Devuelve true si el rol quedó asignado
 * o ya lo tenía; false si no se pudo asignar.
 */
export async function ensureVerifiedRole(
  member: GuildMember,
  roleId: string | null,
  reason: string,
): Promise<boolean> {
  if (!roleId) return true;
  try {
    if (!member.roles.cache.has(roleId)) {
      await member.roles.add(roleId, reason);
    }
    return true;
  } catch (error) {
    logger.warn('No se pudo asignar el rol de verificado', {
      userId: member.id,
      guildId: member.guild.id,
      roleId,
      error,
    });
    return false;
  }
}
