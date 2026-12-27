import type { IncomingMessage, ServerResponse } from 'node:http';
import { CLASH_ROLES } from '../config/constants.js';
import type { ClashRoster, ClashRosterRole, ClashRosterSlots, ClashSlot } from '../types/app.js';
import { logger } from '../utils/logger.js';
import { formatRank } from '../utils/rank.js';
import { requireSession } from './guards.js';
import { HttpError, optionalString, readJsonBody, sendJson } from './http.js';
import { runClashFullRosterPipeline } from './clashPoster.js';
import type { WebContext } from './context.js';

/**
 * Endpoints del roster Clash del portal web (`clash_rosters`):
 *
 * - `GET /api/clash/current`: roster activo + miembros vinculados disponibles.
 * - `POST /api/clash/confirm`: ocup/actualiza el estandarte del usuario
 *   autenticado (vinculado). Al llenarse las 5 líneas: transición atómica
 *   `open → confirmed`, póster IA fire-and-forget y anuncio en
 *   #clash-torneos.
 * - `POST /api/clash/reset`: libera los 5 estandartes para un nuevo Clash.
 */

/** Nº de líneas del roster (5/5). */
const ROSTER_SIZE = CLASH_ROLES.length;

/** Estandartes vacíos con las 5 claves presentes. */
function slotsVacios(): ClashRosterSlots {
  return { TOP: null, JUNGLE: null, MIDDLE: null, BOTTOM: null, UTILITY: null };
}

/** Nº de estandartes ocupados. */
function contarSlotsOcupados(slots: ClashRosterSlots): number {
  return CLASH_ROLES.reduce((count, role) => (slots[role] ? count + 1 : count), 0);
}

/** Serialización JSON del roster (slots tal cual: rol → estandarte|null). */
function serializarRoster(roster: ClashRoster) {
  return {
    id: roster.id,
    title: roster.title,
    scheduledLabel: roster.scheduledLabel,
    status: roster.status,
    posterUrl: roster.posterUrl,
    discordMessageId: roster.discordMessageId,
    updatedAt: roster.updatedAt,
    slots: roster.slots,
  };
}

/**
 * `GET /api/clash/current`: roster activo junto con el listado de miembros
 * vinculados disponibles (con su rol ocupado, si lo hay). Público.
 */
export async function handleClashCurrent(
  ctx: WebContext,
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { database } = ctx.services;
  const roster = await database.getClashRoster();
  if (!roster) {
    throw new HttpError(500, 'roster_unavailable', 'El roster de Clash aún no está sembrado.');
  }

  const [usuarios, soloRanks] = await Promise.all([
    database.listLinkedUsers(),
    database.listRankStates('RANKED_SOLO_5x5').catch(() => []),
  ]);
  const rankByPuuid = new Map(soloRanks.map((rank) => [rank.puuid, rank]));

  const roleByUser = new Map<string, ClashRosterRole>();
  for (const role of CLASH_ROLES) {
    const slot = roster.slots[role];
    if (slot) roleByUser.set(slot.discordId, role);
  }

  sendJson(res, 200, {
    roster: serializarRoster(roster),
    members: usuarios.map((usuario) => {
      const rank = rankByPuuid.get(usuario.puuid);
      return {
        discordId: usuario.discordId,
        riotId: `${usuario.gameName}#${usuario.tagLine}`,
        rankText: rank ? formatRank(rank) : 'Sin elo',
        tier: rank?.tier ?? null,
        inSlot: roleByUser.get(usuario.discordId) ?? null,
      };
    }),
  });
}

/**
 * Resuelve el nombre canónico de un campeón vía Data Dragon; si el catálogo
 * no está disponible o no lo encuentra, conserva el texto tal cual (el
 * estandarte nunca se queda sin campeón por un fallo de red).
 */
async function resolverNombreCampeon(ctx: WebContext, raw: string): Promise<string> {
  try {
    const found = await ctx.services.ddragon.findChampion(raw);
    if (found) return found.name;
  } catch (error) {
    logger.debug('[clash] catálogo Data Dragon no disponible al confirmar campeón', { error });
  }
  return raw;
}

/**
 * `POST /api/clash/confirm` — body `{ role, championName? }`. Requiere sesión
 * de un usuario con cuenta Riot vinculada. Ocupa/actualiza su estandarte
 * evitando duplicar al mismo jugador en dos líneas; al completarse el 5/5
 * dispara el póster + anuncio (fire-and-forget).
 */
export async function handleClashConfirm(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const session = requireSession(ctx, req);
  const { database } = ctx.services;

  const linked = await database.getLinkedUserByDiscordId(session.sub);
  if (!linked) {
    throw new HttpError(
      403,
      'not_linked',
      'Necesitas vincular tu cuenta de Riot (/vincular en Discord) para confirmar un estandarte.',
    );
  }

  const body = await readJsonBody(req);
  const rawRole = optionalString(body, 'role');
  const role = rawRole ? rawRole.toUpperCase() : null;
  if (!role || !(CLASH_ROLES as readonly string[]).includes(role)) {
    throw new HttpError(
      400,
      'invalid_role',
      `role debe ser uno de: ${CLASH_ROLES.join(', ')}.`,
    );
  }
  const targetRole = role as ClashRosterRole;
  const rawChampion = optionalString(body, 'championName');

  const roster = await database.getClashRoster();
  if (!roster) {
    throw new HttpError(500, 'roster_unavailable', 'El roster de Clash aún no está sembrado.');
  }
  if (roster.status !== 'open') {
    throw new HttpError(
      409,
      'roster_confirmed',
      'Este Clash ya está confirmado (5/5). Usa /api/clash/reset para abrir uno nuevo.',
    );
  }

  const slots: ClashRosterSlots = { ...roster.slots };

  // El mismo jugador nunca ocupa dos líneas: si cambió de rol, se libera la
  // anterior en la misma actualización.
  const currentRole = CLASH_ROLES.find(
    (candidate) => slots[candidate]?.discordId === session.sub,
  );
  if (currentRole && currentRole !== targetRole) {
    slots[currentRole] = null;
  }

  const target = slots[targetRole];
  if (target && target.discordId !== session.sub) {
    throw new HttpError(
      409,
      'slot_taken',
      `La línea ${targetRole} ya la ocupa otro jugador.`,
    );
  }

  // Campeón: canónico vía Data Dragon si es posible; si no, se conserva el
  // texto recibido (o el que ya tuviera el estandarte).
  const championName = rawChampion
    ? await resolverNombreCampeon(ctx, rawChampion)
    : target?.championName ?? null;

  // Rango congelado al confirmar: el guardado por el worker (SoloQ); si no
  // existe, "Sin elo" (el webhook de Riot no se llama aquí para no bloquear).
  const rankState = await database.getRankState(linked.puuid, 'RANKED_SOLO_5x5').catch(() => null);
  const slot: ClashSlot = {
    discordId: session.sub,
    riotId: `${linked.gameName}#${linked.tagLine}`,
    tier: rankState?.tier ?? null,
    rank: rankState ? formatRank(rankState) : 'Sin elo',
    championName,
    confirmedAt: new Date().toISOString(),
  };
  slots[targetRole] = slot;

  await database.updateClashRosterSlots(roster.id, slots);

  // ── Disparo automático al 5/5 ─────────────────────────────────────────────
  const completed = contarSlotsOcupados(slots) >= ROSTER_SIZE;
  if (completed) {
    // Transición atómica: solo quien llenó el último cupo dispara el póster.
    const claimed = await database.claimClashRosterConfirmed(roster.id);
    if (claimed) {
      void runClashFullRosterPipeline(ctx, roster.id).catch((error: unknown) =>
        logger.error('[clash] falló el pipeline del póster 5/5', { error }),
      );
    }
  }

  const fresh = (await database.getClashRoster().catch(() => null)) ?? {
    ...roster,
    slots,
    status: completed ? ('confirmed' as const) : roster.status,
  };

  sendJson(res, 200, {
    ok: true,
    completed,
    movedFrom: currentRole && currentRole !== targetRole ? currentRole : null,
    roster: serializarRoster(fresh),
  });
}

/**
 * `POST /api/clash/reset` — reinicia el roster para un nuevo Clash: los 5
 * estandartes quedan libres, `status = 'open'` y se limpian póster y mensaje
 * de anuncio. Requiere sesión iniciada.
 */
export async function handleClashReset(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  requireSession(ctx, req);
  const { database } = ctx.services;

  const roster = await database.getClashRoster();
  if (!roster) {
    throw new HttpError(500, 'roster_unavailable', 'El roster de Clash aún no está sembrado.');
  }

  await database.resetClashRoster(roster.id);
  const fresh =
    (await database.getClashRoster().catch(() => null)) ??
    ({
      ...roster,
      slots: slotsVacios(),
      status: 'open' as const,
      posterUrl: null,
      discordMessageId: null,
    } satisfies ClashRoster);

  logger.info('Roster de Clash reiniciado desde el portal web', { rosterId: roster.id });

  sendJson(res, 200, { ok: true, roster: serializarRoster(fresh) });
}
