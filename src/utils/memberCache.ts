import type { Collection, Guild, GuildMember } from 'discord.js';
import { logger } from './logger.js';

export type MemberCollection = Collection<string, GuildMember>;

/**
 * Máximo tiempo (ms) que se espera por `guild.members.fetch()` antes de
 * rendirse, para que la sincronización del `ready` ni `/sin-vincular` queden
 * colgados si el gateway no devuelve el chunk de miembros.
 */
const MEMBER_FETCH_TIMEOUT_MS = 60_000;

/**
 * Promesa del fetch masivo de miembros EN VUELO, indexada por id de guild.
 * Funciona como lock: los llamadores concurrentes (sincronización del `ready`
 * y `/sin-vincular`) reutilizan la misma promesa y nunca envían
 * `guild.members.fetch()` dos veces en paralelo, que es lo que dispara el
 * rate limit del gateway (opcode 8).
 */
const membersFetchPromise = new Map<string, Promise<MemberCollection | null>>();

/**
 * Ejecuta un único fetch controlado y completo de miembros para un guild.
 *
 * - Si ya hay un fetch en vuelo para el mismo guild, devuelve la promesa
 *   existente (`membersFetchPromise`) en vez de iniciar otro fetch.
 * - Nunca lanza: si Discord limita (opcode 8/rate limit) o la petición hace
 *   timeout, loguea WARN y resuelve `null` para que el llamador pueda usar la
 *   caché local sin romper el arranque ni el comando.
 */
export function fetchGuildMembersOnce(guild: Guild): Promise<MemberCollection | null> {
  const promesaEnVuelo = membersFetchPromise.get(guild.id);
  if (promesaEnVuelo) return promesaEnVuelo;

  const promesa = fetchGuildMembers(guild).finally(() => {
    membersFetchPromise.delete(guild.id);
  });
  membersFetchPromise.set(guild.id, promesa);
  return promesa;
}

async function fetchGuildMembers(guild: Guild): Promise<MemberCollection | null> {
  try {
    const miembros = await Promise.race([
      guild.members.fetch(),
      timeoutPromise(MEMBER_FETCH_TIMEOUT_MS),
    ]);
    logger.info('Lista completa de miembros obtenida', {
      guildId: guild.id,
      memberCount: guild.memberCount,
      fetched: miembros.size,
      cacheSize: guild.members.cache.size,
    });
    return miembros;
  } catch (error) {
    logger.warn(
      'No se pudo completar el fetch masivo de miembros (¿rate limit opcode 8 o timeout?); se seguirá con la caché local',
      { guildId: guild.id, error },
    );
    return null;
  }
}

function timeoutPromise(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timeout de ${ms} ms esperando a guild.members.fetch()`)),
      ms,
    );
    timer.unref();
  });
}
