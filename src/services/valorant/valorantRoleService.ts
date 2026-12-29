import type { Guild, Role } from 'discord.js';
import { VALORANT_COLORS } from '../../config/constants.js';
import type { BotContext } from '../../types/bot.js';
import { logger } from '../../utils/logger.js';
import { assignExclusive, ensureRole } from '../roleSyncService.js';
import type { ValorantRankInfo } from './valorantService.js';

/**
 * Roles automáticos de VALORANT (rango + agente más jugado), diseñados para
 * NO interferir con los roles de LoL (`roleSyncService`):
 *
 * - **Familia de rango**: roles con prefijo `Valorant ` (`Valorant Platino`,
 *   `Valorant Radiante`…). Nombres DISTINTOS a los de LoL (`Platino`,
 *   `Diamante`…) a propósito: al asignar o limpiar un rol de rango de
 *   VALORANT jamás se toca el rol de rango de LoL del miembro (y viceversa).
 * - **Familia de agente**: roles `Agente <Nombre>` (p. ej. `Agente Jett`),
 *   creados bajo demanda; la familia son todos los roles del guild que
 *   empiezan por `Agente ` (mismo patrón que `Main <Campeón>` en LoL).
 *
 * La asignación reutiliza `assignExclusive` (limpieza de familia + respeto de
 * jerarquía/permisos con logs WARN) y los datos salen de la MISMA lógica que
 * `/perfil` (`ProfileService.getValorantRank` y `getValorantTopAgentes`).
 *
 * RESILIENCIA: ningún camino lanza — HenrikDev lento/429 (el cliente ya
 * espaciúa y reintenta con backoff), permisos faltantes o miembro no
 * encontrado se loguean y la vinculación/worker continúa. Ninguna operación
 * de estos roles publica mensajes, así que no hay riesgo de menciones; toda
 * publicación futura de este módulo debe llevar `allowedMentions: { parse: [] }`.
 */

/** Prefijo de los roles de agente más jugados (`Agente Jett`, …). */
export const PREFIJO_ROL_AGENTE = 'Agente ';

/**
 * Roles de rango de VALORANT gestionados: nombre visible (prefijo `Valorant `
 * para no chocar con la familia de LoL), color y tiers canónicos de Riot/HenrikDev
 * (`tiers`) + alias en español (`alias`) por si la etiqueta llega traducida.
 * `Unranked` no tiene rol: no se asigna ninguno (y no se borran los previos).
 */
export const VALORANT_RANK_ROLE_DEFS = [
  { name: 'Valorant Hierro', color: 0x6e7b8b, tiers: ['IRON'], alias: ['hierro'] },
  { name: 'Valorant Bronce', color: 0xa97142, tiers: ['BRONZE'], alias: ['bronce'] },
  { name: 'Valorant Plata', color: 0x95a5a6, tiers: ['SILVER'], alias: ['plata'] },
  { name: 'Valorant Oro', color: 0xf1c40f, tiers: ['GOLD'], alias: ['oro'] },
  { name: 'Valorant Platino', color: 0x1fbfa6, tiers: ['PLATINUM'], alias: ['platino'] },
  { name: 'Valorant Diamante', color: 0x5dade2, tiers: ['DIAMOND'], alias: ['diamante'] },
  { name: 'Valorant Ascendente', color: 0x2ecc71, tiers: ['ASCENDANT'], alias: ['ascendente'] },
  { name: 'Valorant Inmortal', color: 0xff4655, tiers: ['IMMORTAL'], alias: ['inmortal'] },
  { name: 'Valorant Radiante', color: 0xf8c630, tiers: ['RADIANT'], alias: ['radiante'] },
] as const satisfies ReadonlyArray<{
  name: string;
  color: number;
  tiers: readonly string[];
  alias: readonly string[];
}>;

/** Resultado de sincronizar los roles de VALORANT de un miembro. */
export interface ValorantRoleOutcome {
  ok: boolean;
  /** Rol de rango asignado (p. ej. `Valorant Platino`); null si no aplicó. */
  rankRole: string | null;
  /** Rol de agente asignado (p. ej. `Agente Jett`); null si no aplicó. */
  agentRole: string | null;
  note?: string;
}

/** Normaliza texto para comparar tiers: minúsculas, sin acentos ni símbolos. */
function normalizar(valor: string): string {
  return valor
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z]/g, '');
}

/**
 * Rol de rango de VALORANT correspondiente a un MMR (misma fuente que
 * `/perfil`): se prueba la etiqueta completa de Riot (`currenttierpatched`,
 * p. ej. `Ascendant 1`) y, si no, el tier legible; se toma la PRIMERA palabra
 * y se busca en la familia `Valorant ` (tiers en inglés y alias en español).
 * Devuelve el nombre del rol o null (`Unranked`, tier desconocido o sin
 * datos). Función pura: la prueban las pruebas unitarias.
 */
export function resolverTierValorant(rank: ValorantRankInfo | null): string | null {
  if (!rank) return null;
  for (const candidato of [rank.etiqueta, rank.tier]) {
    if (!candidato) continue;
    const primeraPalabra = normalizar(candidato.split(/\s+/)[0] ?? '');
    if (!primeraPalabra) continue;
    const def = VALORANT_RANK_ROLE_DEFS.find(
      (candidate) =>
        candidate.tiers.some((tier) => normalizar(tier) === primeraPalabra) ||
        candidate.alias.some((a) => normalizar(a) === primeraPalabra),
    );
    if (def) return def.name;
  }
  return null;
}

/** Nombre del rol de agente más jugado (`Agente <Nombre>`). */
export function nombreRolAgente(agente: string): string {
  return `${PREFIJO_ROL_AGENTE}${agente}`;
}

/**
 * Asegura los 9 roles de rango de VALORANT (familia `Valorant `): una sola
 * consulta REST de roles para no duplicar por caché desactualizada y creación
 * bajo demanda de los que falten. Si faltan permisos de creación, cada fallo
 * se loguea en WARN y el rol simplemente no existe (la asignación se omite).
 */
export async function ensureValorantRankRoles(guild: Guild): Promise<Role[]> {
  await guild.roles.fetch().catch(() => undefined);
  const roles: Role[] = [];
  for (const def of VALORANT_RANK_ROLE_DEFS) {
    const role = await ensureRole(
      guild,
      def.name,
      def.color,
      'LOLSITO: roles de rango de VALORANT',
    );
    if (role) roles.push(role);
  }
  return roles;
}

/** Roles de agente de la familia `Agente ` existentes en el guild. */
function agenteRolesDe(guild: Guild): Role[] {
  return [...guild.roles.cache.values()].filter((role) =>
    role.name.startsWith(PREFIJO_ROL_AGENTE),
  );
}

/**
 * Sincroniza los roles automáticos de VALORANT de un miembro:
 *
 * 1. **Throttle** (`valorant_role_sync`): si el rango Y el agente se
 *    sincronizaron dentro de la vigencia (`VALORANT_ROLE_SYNC_EXPIRY_HOURS`,
 *    default 6 h) y no se fuerza, no se consulta nada (el worker periódico
 *    tampoco re-consulta a todos en cada vuelta).
 * 2. **Rango**: MMR por la misma lógica de `/perfil`
 *    (`ProfileService.getValorantRank`, endpoint por PUUID con fallback a
 *    name+TAG) → rol `Valorant <tier>` asignado de forma EXCLUSIVA dentro de
 *    su familia (los rangos antiguos de VALORANT se quitan; los roles de LoL
 *    no se tocan). Unranked o API caída: no se asigna ni se borra nada; solo
 *    se marca la sincronización cuando el resultado es definitivo.
 * 3. **Agente**: agente más jugado (`getValorantTopAgentes`: caché local
 *    `valorant_match_reports` + HenrikDev `v3/matches`) → rol
 *    `Agente <Nombre>` exclusivo de su familia. Sin historial todavía: no se
 *    marca, para que el worker reintente y el rol aparezca en cuanto el
 *    poller siembre el historial.
 *
 * Jerarquía/permisos: `assignExclusive` solo toca roles editables por el bot
 * y loguea WARN claro cuando un rol no es editable o falla la asignación.
 * NUNCA lanza: cualquier fallo queda en `outcome.note` + log.
 */
export async function syncValorantUserRoles(
  context: BotContext,
  discordId: string,
  reason: string,
  opciones: { force?: boolean } = {},
): Promise<ValorantRoleOutcome> {
  const outcome: ValorantRoleOutcome = { ok: false, rankRole: null, agentRole: null };

  try {
    // ── Throttle por marca de tiempo (valorant_role_sync) ──
    const sync = await context.database.getValorantRoleSync(discordId);
    const vigenciaMs = context.config.valorantRoleSyncExpiryHours * 3_600_000;
    const ahora = Date.now();
    const esVigente = (iso: string | null): boolean =>
      iso !== null && Number.isFinite(Date.parse(iso)) && Date.parse(iso) > ahora - vigenciaMs;
    const rankPendiente = opciones.force === true || !esVigente(sync?.rankSyncedAt ?? null);
    const agentePendiente = opciones.force === true || !esVigente(sync?.agentSyncedAt ?? null);
    if (!rankPendiente && !agentePendiente) {
      outcome.ok = true;
      outcome.note = 'ya sincronizado (vigente)';
      return outcome;
    }

    // ── Cuenta vinculada con opt-in de VALORANT ──
    const account = await context.database.getLinkedAccountByDiscordId(discordId);
    if (!account) {
      outcome.note = 'El usuario no tiene ninguna cuenta de Riot vinculada';
      return outcome;
    }
    if (account.valorantEnabled !== true && account.valorantRiotId === null) {
      outcome.note = 'El usuario no tiene cuenta de VALORANT vinculada';
      return outcome;
    }

    // ── Guild + miembro (fetch puntual, nunca masivo: sin opcode 8) ──
    const guild = await context.client.guilds.fetch(context.config.discordGuildId);
    const member =
      guild.members.cache.get(discordId) ??
      (await guild.members.fetch(discordId).catch(() => null));
    if (!member) {
      outcome.note = 'Miembro no encontrado en el servidor';
      return outcome;
    }

    // ── Rol de rango (familia `Valorant `) ──
    if (rankPendiente) {
      // getValorantRank nunca lanza (null = sin rango o API caída).
      const rank = await context.profiles.getValorantRank(account);
      const nombreRol = resolverTierValorant(rank);
      if (nombreRol) {
        const rankRoles = await ensureValorantRankRoles(guild);
        const role = rankRoles.find((candidate) => candidate.name === nombreRol) ?? null;
        if (role) {
          // Limpieza de familia: quita otros rangos de VALORANT del miembro
          // (nunca los de LoL) y respeta jerarquía/permisos del bot.
          await assignExclusive(member, [role], rankRoles, reason);
          outcome.rankRole = role.name;
        }
      }
      // Solo se marca la sincronización cuando el resultado es DEFINITIVO
      // (rango resuelto, incluido `Unranked` explícito). Si la API falló
      // (null), queda pendiente y el worker reintenta en el siguiente ciclo
      // (los lotes son pequeños: el coste está acotado).
      if (rank !== null) {
        await context.database.saveValorantRoleSync(discordId, {
          rankSyncedAt: new Date().toISOString(),
          lastRankTier: rank.etiqueta ?? rank.tier,
        });
      }
    }

    // ── Rol de agente más jugado (familia `Agente `) ──
    if (agentePendiente) {
      // Misma lógica de datos que /perfil (caché local + HenrikDev); sin
      // iconos: el worker de roles solo necesita el nombre.
      const topAgentes = await context.profiles.getValorantTopAgentes(account, 1, false);
      const topAgente = topAgentes[0]?.nombre ?? null;
      if (topAgente) {
        const agentRole = await ensureRole(
          guild,
          nombreRolAgente(topAgente),
          VALORANT_COLORS.brand,
          'LOLSITO: rol de agente más jugado de VALORANT',
        );
        if (agentRole) {
          // La familia se calcula DESPUÉS de asegurar el rol (el caché del
          // guild ya incluye el recién creado): limpieza de agentes previos.
          await assignExclusive(member, [agentRole], agenteRolesDe(guild), reason);
          outcome.agentRole = agentRole.name;
        }
        // Consulta completada con datos: se marca la sincronización (aunque
        // Discord no pudiera aplicar el rol, el fallo ya quedó logueado y
        // evitamos reintentos en cada vuelta).
        await context.database.saveValorantRoleSync(discordId, {
          agentSyncedAt: new Date().toISOString(),
          lastAgent: topAgente,
        });
      }
      // Sin historial (topAgente = null): NO se marca `agent_synced_at`, así
      // el worker reintenta en el próximo ciclo y el rol aparece en cuanto el
      // poller de VALORANT siembre el historial de partidas.
    }

    outcome.ok = true;
  } catch (error) {
    outcome.note = error instanceof Error ? error.message : String(error);
    logger.warn('Falló la sincronización de roles de VALORANT', { discordId, error });
  }

  return outcome;
}

/**
 * Dispara `syncValorantUserRoles` SIN bloquear al llamador (fire-and-forget,
 * igual que `syncUserRolesAsync` de LoL): con `force: true` re-sincroniza
 * aunque el throttle diga vigente (uso al vincular). Lo usan `/vincular` y la
 * vinculación por DM cuando `juego` es `valorant` o `ambos`: la vinculación
 * JAMÁS falla porque HenrikDev responda lento o con 429.
 */
export function syncValorantRolesAsync(
  context: BotContext,
  discordId: string,
  reason: string,
): void {
  void syncValorantUserRoles(context, discordId, reason, { force: true }).then((outcome) => {
    if (!outcome.ok) {
      logger.warn('Sincronización de roles de VALORANT no completada', {
        discordId,
        reason,
        ...outcome,
      });
    }
  });
}