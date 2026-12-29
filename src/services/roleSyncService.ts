import { COLORS } from '../config/constants.js';
import type { LeagueRole, LinkedUser } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import type { RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import { rankOrdinal } from '../utils/rank.js';
import type { Guild, GuildMember, Role } from 'discord.js';

/** Roles de rango: nombre visible, color representativo y tiers de League-V4. */
export const RANK_ROLE_DEFS = [
  { name: 'Hierro', color: 0x6e7b8b, tiers: ['IRON'] },
  { name: 'Bronce', color: 0xa97142, tiers: ['BRONZE'] },
  { name: 'Plata', color: 0x95a5a6, tiers: ['SILVER'] },
  { name: 'Oro', color: 0xf1c40f, tiers: ['GOLD'] },
  { name: 'Platino', color: 0x1fbfa6, tiers: ['PLATINUM'] },
  { name: 'Esmeralda', color: 0x2ecc71, tiers: ['EMERALD'] },
  { name: 'Diamante', color: 0x5dade2, tiers: ['DIAMOND'] },
  { name: 'Maestro+', color: 0x9b59b6, tiers: ['MASTER', 'GRANDMASTER', 'CHALLENGER'] },
] as const satisfies ReadonlyArray<{
  name: string;
  color: number;
  tiers: readonly string[];
}>;

/** Roles de línea/main con su clave interna. */
export const LINE_ROLE_DEFS = [
  { key: 'top', name: 'Main Top', color: 0xd35400 },
  { key: 'jungle', name: 'Main Jungla', color: 0x27ae60 },
  { key: 'mid', name: 'Main Mid', color: 0x2980b9 },
  { key: 'adc', name: 'Main ADC', color: 0xf39c12 },
  { key: 'support', name: 'Main Support', color: 0x9b59b6 },
] as const satisfies ReadonlyArray<{ key: LeagueRole; name: string; color: number }>;

/** teamPosition (Match-V5) → clave de línea. */
const TEAM_POSITION_TO_LINE: Record<string, LeagueRole> = {
  TOP: 'top',
  JUNGLE: 'jungle',
  MIDDLE: 'mid',
  BOTTOM: 'adc',
  SUPPORT: 'support',
};

export interface RoleSyncOutcome {
  ok: boolean;
  rankRole: string | null;
  lineRole: string | null;
  championRole: string | null;
  note?: string;
}

export interface MainDetection {
  lineKey: LeagueRole | null;
  championName: string | null;
}

/**
 * Asegura un rol gestionado (lo crea con permisos base limpios si falta). Lo
 * reutilizan tanto la sincronización de roles de LoL como la de VALORANT
 * (`valorantRoleService`): `reason` permite auditar el origen de la creación.
 */
export async function ensureRole(
  guild: Guild,
  name: string,
  color: number,
  reason = 'LOLSITO: roles automáticos de rango/main',
): Promise<Role | null> {
  const existing = guild.roles.cache.find((role) => role.name === name);
  if (existing) return existing;
  try {
    return await guild.roles.create({
      name,
      // `color` está deprecado en RoleManager#create() (avisa en runtime);
      // la forma actual es `colors: { primaryColor }`.
      colors: { primaryColor: color },
      permissions: [],
      mentionable: false,
      reason,
    });
  } catch (error) {
    logger.warn('No se pudo crear un rol gestionado', { name, error });
    return null;
  }
}

/** Crea (si faltan) los 8 roles de rango y los 5 de línea. */
export async function ensureManagedRoles(guild: Guild): Promise<{
  rankRoles: Role[];
  lineRoles: Role[];
}> {
  // Una sola consulta REST de roles para no duplicar por caché desactualizada.
  await guild.roles.fetch().catch(() => undefined);

  const rankRoles: Role[] = [];
  for (const def of RANK_ROLE_DEFS) {
    const role = await ensureRole(guild, def.name, def.color);
    if (role) rankRoles.push(role);
  }
  const lineRoles: Role[] = [];
  for (const def of LINE_ROLE_DEFS) {
    const role = await ensureRole(guild, def.name, def.color);
    if (role) lineRoles.push(role);
  }
  return { rankRoles, lineRoles };
}

function rankRoleForTier(tier: string, rankRoles: readonly Role[]): Role | null {
  const upper = tier.toUpperCase();
  const def = RANK_ROLE_DEFS.find((candidate) =>
    (candidate.tiers as readonly string[]).includes(upper),
  );
  if (!def) return null;
  return rankRoles.find((role) => role.name === def.name) ?? null;
}

function lineRoleName(lineKey: LeagueRole): string {
  return LINE_ROLE_DEFS.find((def) => def.key === lineKey)?.name ?? '';
}

/**
 * Asigna `keep` y elimina de `managed` los roles gestionados que sobraron
 * (limpieza de familia: al asignar un rol nuevo se quitan los anteriores de
 * la misma familia, p. ej. rangos antiguos). Respeta la jerarquía: solo toca
 * roles editables por el bot (nunca roles por encima de su rol más alto) y
 * jamás lanza. Lo reutilizan los roles de LoL y los de VALORANT.
 */
export async function assignExclusive(
  member: GuildMember,
  keep: readonly Role[],
  managed: readonly Role[],
  reason: string,
): Promise<void> {
  const keepIds = new Set(keep.map((role) => role.id));
  for (const role of managed) {
    if (keepIds.has(role.id)) continue;
    if (!member.roles.cache.has(role.id)) continue;
    if (!role.editable) continue;
    await member.roles
      .remove(role, reason)
      .catch((error: unknown) =>
        logger.warn('No se pudo quitar un rol gestionado', {
          userId: member.id,
          role: role.name,
          error,
        }),
      );
  }
  for (const role of keep) {
    if (member.roles.cache.has(role.id)) continue;
    if (!role.editable) {
      logger.warn('Rol gestionado no editable (jerarquía/permisos del bot)', {
        userId: member.id,
        role: role.name,
      });
      continue;
    }
    await member.roles
      .add(role, reason)
      .catch((error: unknown) =>
        logger.warn('No se pudo asignar un rol gestionado', {
          userId: member.id,
          role: role.name,
          error,
        }),
      );
  }
}

/**
 * Rango más alto del jugador (Solo/Dúo vs Flex): primero `rank_state` (lo
 * mantiene fresco el worker, sin llamadas a Riot) y, si no hay datos, intento
 * en vivo con League-V4 (cacheado) con fallback seguro ante rate limits.
 */
async function resolveHighestRank(
  context: BotContext,
  user: LinkedUser,
): Promise<RankSnapshot | null> {
  const [solo, flex] = await Promise.all([
    context.database.getRankState(user.puuid, 'RANKED_SOLO_5x5'),
    context.database.getRankState(user.puuid, 'RANKED_FLEX_SR'),
  ]);

  const candidates = [solo, flex].filter(
    (rank): rank is RankSnapshot => rank !== null && rank.tier !== null,
  );
  if (candidates.length > 0) {
    return candidates.sort(
      (a, b) => (rankOrdinal(b) ?? -1) - (rankOrdinal(a) ?? -1),
    )[0] ?? null;
  }

  try {
    const ranks = await context.riot.getRankSet(user.puuid);
    const live = [ranks.solo, ranks.flex].filter((rank) => rank.tier !== null);
    if (live.length === 0) return null;
    return live.sort((a, b) => (rankOrdinal(b) ?? -1) - (rankOrdinal(a) ?? -1))[0] ?? null;
  } catch (error) {
    logger.warn('No se pudo resolver el rango del usuario', {
      discordId: user.discordId,
      error,
    });
    return null;
  }
}

/**
 * Detecta el main: campeón #1 por maestría (Champion-Mastery-V4) y línea más
 * jugada (Match-V5, últimos 10). Si Riot limita (rate limit), cada parte se
 * omite de forma segura sin romper la sincronización.
 */
async function detectMainLine(context: BotContext, user: LinkedUser): Promise<MainDetection> {
  let championName: string | null = null;
  try {
    const masteries = await context.riot.getTopMasteries(user.puuid, 1);
    const top = masteries[0];
    if (top) {
      const catalog = await context.ddragon.getChampionCatalog();
      championName = catalog.byKey.get(top.championId)?.name ?? null;
    }
  } catch (error) {
    logger.warn('No se pudo detectar el campeón main (¿rate limit de Riot?)', {
      discordId: user.discordId,
      error,
    });
  }

  let lineKey: LeagueRole | null = null;
  try {
    const matchIds = await context.riot.getRecentMatchIds(user.puuid, 10);
    const counts = new Map<LeagueRole, number>();
    for (const matchId of matchIds.slice(0, 10)) {
      const match = await context.riot.getMatch(matchId);
      const participant = match.info.participants.find((p) => p.puuid === user.puuid);
      const position = participant?.teamPosition?.toUpperCase();
      if (!position) continue;
      const line = TEAM_POSITION_TO_LINE[position];
      if (line) counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    let best = 0;
    for (const [line, count] of counts) {
      if (count > best) {
        best = count;
        lineKey = line;
      }
    }
  } catch (error) {
    logger.warn(
      'No se pudo detectar la línea main (¿rate limit de Riot?); se omite el rol de línea',
      { discordId: user.discordId, error },
    );
  }

  return { lineKey, championName };
}

/**
 * Sincroniza los roles automáticos de un miembro vinculado:
 * - Rol de rango correspondiente a su rango más alto (removiendo los demás).
 * - Rol de línea (Main Top/Jungla/Mid/ADC/Support) + rol `Main <Campeón>` del
 *   campeón #1 por maestría, cuando se pueden detectar.
 *
 * Solo usa fetch puntual del miembro (nunca `guild.members.fetch()` masivo,
 * para no disparar opcode 8) y respeta la jerarquía de roles del bot.
 */
export async function syncUserRoles(
  context: BotContext,
  discordId: string,
): Promise<RoleSyncOutcome> {
  const outcome: RoleSyncOutcome = { ok: false, rankRole: null, lineRole: null, championRole: null };

  try {
    const guild = await context.client.guilds.fetch(context.config.discordGuildId);
    const member =
      guild.members.cache.get(discordId) ??
      (await guild.members.fetch(discordId).catch(() => null));
    if (!member) {
      outcome.note = 'Miembro no encontrado en el servidor';
      return outcome;
    }

    const user = await context.database.getLinkedUserByDiscordId(discordId);
    if (!user) {
      outcome.note = 'El usuario no tiene cuenta de Riot vinculada';
      return outcome;
    }

    const { rankRoles, lineRoles } = await ensureManagedRoles(guild);

    // ── Rango ──
    const highest = await resolveHighestRank(context, user);
    if (highest?.tier) {
      const rankRole = rankRoleForTier(highest.tier, rankRoles);
      if (rankRole) {
        await assignExclusive(member, [rankRole], rankRoles, 'LOLSITO: rango actualizado');
        outcome.rankRole = rankRole.name;
      }
    }

    // ── Main / línea ──
    const main = await detectMainLine(context, user);
    const lineRoleNames = new Set<string>(LINE_ROLE_DEFS.map((def) => def.name));
    const championRoles = guild.roles.cache.filter(
      (role) => role.name.startsWith('Main ') && !lineRoleNames.has(role.name),
    );
    const managedMain: Role[] = [...lineRoles, ...championRoles.values()];
    const keep: Role[] = [];

    if (main.lineKey) {
      const lineRole = lineRoles.find((role) => role.name === lineRoleName(main.lineKey!));
      if (lineRole) keep.push(lineRole);
    }
    if (main.championName) {
      const championRole = await ensureRole(guild, `Main ${main.championName}`, COLORS.purple);
      if (championRole) keep.push(championRole);
    }

    if (keep.length > 0) {
      await assignExclusive(member, keep, managedMain, 'LOLSITO: main/línea detectada');
      outcome.lineRole =
        keep.find((role) => lineRoleNames.has(role.name))?.name ?? null;
      outcome.championRole =
        keep.find((role) => !lineRoleNames.has(role.name))?.name ?? null;
    }

    outcome.ok = true;
  } catch (error) {
    outcome.note = error instanceof Error ? error.message : String(error);
    logger.warn('Falló la sincronización de roles', { discordId, error });
  }

  return outcome;
}

/**
 * Asignación manual de línea (la usan los botones de `/panel-roles`): deja
 * exactamente un rol de línea en el miembro. `lineKey = null` los quita todos.
 */
export async function setManualLineRole(
  context: BotContext,
  member: GuildMember,
  lineKey: LeagueRole | null,
): Promise<string | null> {
  const guild = member.guild;
  const { lineRoles } = await ensureManagedRoles(guild);

  if (lineKey === null) {
    await assignExclusive(member, [], lineRoles, 'LOLSITO: línea quitada manualmente');
    return null;
  }

  const lineRole = lineRoles.find((role) => role.name === lineRoleName(lineKey));
  if (!lineRole) return null;
  await assignExclusive(member, [lineRole], lineRoles, 'LOLSITO: línea elegida manualmente');
  return lineRole.name;
}

/** Dispara `syncUserRoles` sin bloquear al llamador (fire-and-forget con log). */
export function syncUserRolesAsync(context: BotContext, discordId: string, reason: string): void {
  void syncUserRoles(context, discordId).then((outcome) => {
    if (!outcome.ok) {
      logger.warn('Sincronización de roles no completada', { discordId, reason, ...outcome });
    }
  });
}
