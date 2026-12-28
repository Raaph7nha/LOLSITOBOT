import { buildProfileEmbed } from '../embeds/profileEmbed.js';
import type { BotContext } from '../types/bot.js';
import { getDiscordErrorCode } from './discordEventService.js';
import { logger } from '../utils/logger.js';

/**
 * DM de confirmación de vinculación con carta de perfil.
 *
 * Reutiliza el generador de la carta de `/perfil` (`buildProfileEmbed` con
 * `profiles.getProfile`: Riot ID, rango/liga Solo y Flex, campeón #1 de
 * maestría y estadísticas/estado en vivo) y advierte si la cuenta fue
 * vinculada por el propio jugador o por un administrador del servidor.
 *
 * El envío es UNA sola vez por vinculación: tanto si el DM se envía bien como
 * si falla por DMs cerrados (50007), se marca `link_dm_notified_at = NOW()`
 * en `linked_users`. Otros errores no marcan (se reintentará en el próximo
 * arranque) y quedan en WARN.
 */

/** Pausa entre DMs del backfill de ya vinculados (~1.5 s). */
const DM_BACKFILL_PAUSE_MS = 1_500;

/**
 * Envía por DM al miembro objetivo la confirmación de vinculación con su
 * carta de perfil actualizada. `linkedByDiscordId` es quien ejecutó la
 * vinculación (null/histórico = se asume propia).
 *
 * Devuelve true si el DM llegó al destinatario. Nunca lanza.
 */
export async function sendLinkConfirmationDm(
  context: BotContext,
  targetDiscordId: string,
  linkedByDiscordId: string | null,
): Promise<boolean> {
  try {
    const vinculado = await context.database.getLinkedUserByDiscordId(targetDiscordId);
    if (!vinculado) {
      logger.warn('DM de vinculación omitido: el usuario ya no tiene vínculo', {
        targetDiscordId,
      });
      return false;
    }

    // Carta de perfil actualizada (la misma tarjeta que genera /perfil).
    const profile = await context.profiles.getProfile(vinculado);
    const embed = await buildProfileEmbed(profile, context.ddragon);

    // Atribución: vinculada por el propio jugador o por un administrador.
    const attribution = await buildLinkAttribution(context, targetDiscordId, linkedByDiscordId);

    const usuario = await context.client.users.fetch(targetDiscordId);
    await usuario.send({
      content: [
        `🎉 ¡Tu cuenta de Riot **${vinculado.gameName}#${vinculado.tagLine}** quedó vinculada a tu usuario de Discord!`,
        attribution,
        '',
        'Esta es tu carta de perfil actualizada. Explora el servidor con `/leaderboard` y `/buscar-equipo`.',
      ].join('\n'),
      embeds: [embed],
    });

    await context.database.markLinkDmNotified(targetDiscordId);
    logger.info('DM de confirmación de vinculación enviado', { targetDiscordId });
    return true;
  } catch (error) {
    if (getDiscordErrorCode(error) === 50007) {
      // DMs cerrados: se marca igualmente para no reintentar nunca más.
      await context.database.markLinkDmNotified(targetDiscordId).catch(() => undefined);
      logger.warn('DM de vinculación no enviado (DMs cerrados, 50007); marcado como notificado', {
        targetDiscordId,
      });
      return false;
    }
    logger.warn('No se pudo enviar el DM de confirmación de vinculación', {
      targetDiscordId,
      error,
    });
    return false;
  }
}

/**
 * Backfill de arranque: envía la carta de perfil por DM, uno por uno y con
 * ~1.5 s de pausa, a todos los usuarios ya vinculados que nunca han sido
 * notificados (`link_dm_notified_at IS NULL`). Nunca lanza.
 */
export async function backfillLinkConfirmationDms(context: BotContext): Promise<void> {
  try {
    const pendientes = await context.database.listLinkedUsersPendingDmNotification();
    if (pendientes.length === 0) return;

    logger.info('Enviando DMs de confirmación a usuarios ya vinculados', {
      count: pendientes.length,
    });
    for (const [index, vinculado] of pendientes.entries()) {
      if (index > 0) await sleep(DM_BACKFILL_PAUSE_MS);
      await sendLinkConfirmationDm(context, vinculado.discordId, vinculado.linkedByDiscordId);
    }
  } catch (error) {
    logger.warn('Falló el backfill de DMs de vinculación', { error });
  }
}

/**
 * Texto de atribución del DM: la cuenta fue vinculada por el propio jugador
 * (`!linkedByDiscordId || linkedByDiscordId === targetDiscordId`) o por un
 * administrador del servidor (mención `<@id>` + nombre resuelto).
 */
async function buildLinkAttribution(
  context: BotContext,
  targetDiscordId: string,
  linkedByDiscordId: string | null,
): Promise<string> {
  const isSelf = !linkedByDiscordId || linkedByDiscordId === targetDiscordId;
  if (isSelf) {
    return 'La vinculaste tú mismo/a (`/vincular` o respondiendo al bot por DM). ✅';
  }

  // Vinculada por un administrador del servidor: mención + nombre.
  const guild = context.client.guilds.cache.get(context.config.discordGuildId) ?? null;
  let adminName: string | null = null;
  if (guild) {
    const member = await guild.members.fetch(linkedByDiscordId).catch(() => null);
    adminName = member?.displayName ?? null;
  }
  if (!adminName) {
    const adminUser = await context.client.users.fetch(linkedByDiscordId).catch(() => null);
    adminName = adminUser?.globalName ?? adminUser?.username ?? null;
  }

  const namePart = adminName ? `**${adminName}**` : 'un administrador del servidor';
  return `Tu cuenta fue vinculada por un administrador del servidor: <@${linkedByDiscordId}> (${namePart}).`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
