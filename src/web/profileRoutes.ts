import type { IncomingMessage, ServerResponse } from 'node:http';
import { RANKED_QUEUES } from '../config/constants.js';
import type { LinkedAccount } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import { discordAvatarUrl } from './session.js';
import { fetchGuildMembersOnce } from '../utils/memberCache.js';
import { normalizeLookup, sanearDescripcionPerfil } from '../utils/text.js';
import { formatRank } from '../utils/rank.js';
import type { WebContext } from './context.js';
import { requireSession } from './guards.js';
import { HttpError, readJsonBody, sendJson } from './http.js';

/**
 * API pública de solo lectura de la sección COMUNITARIA de Perfiles y
 * Scouting del portal web LIGOLEYEN:
 *
 * - `GET /api/profiles`: tarjetas de todos los miembros de Discord con cuentas
 *   vinculadas (avatar/nombre de Discord, descripción general y sus cuentas
 *   principales/secundarias de LoL y VALORANT con el rango actual guardado en
 *   `rank_state` / `valorant_rank_state`). Filtros: `q` (búsqueda por nombre
 *   de Discord o Riot ID) y `juego` (`lol` | `valorant`).
 * - `GET /api/profiles/:discordId`: perfil completo del miembro — todas sus
 *   cuentas vinculadas, descripción general, Top 3 de campeones por maestría
 *   (`champion-mastery/v4` con caché en memoria/Neon + imágenes oficiales de
 *   Data Dragon) o Top 3 agentes más jugados desde el historial guardado en
 *   Neon (+ retratos oficiales de valorant-api.com), e historial de partidas
 *   guardadas en Neon PAGINADO (`pagina` + `limite`).
 * - `POST /api/profiles/bio`: protegido (sesión del portal); el usuario actualiza
 *   SU PROPIA descripción general. El texto se sanea con
 *   `sanearDescripcionPerfil` (sin menciones, sin URLs, máx. 280 caracteres).
 *
 * Ningún endpoint expone datos que no estén ya en Neon o en las APIs oficiales
 * (Riot/Data Dragon/valorant-api.com): no hay generación por IA en esta sección.
 */

/** Claves estables de las cuentas de un perfil (selector de la web). */
export type ClaveCuentaPerfil = 'lol-principal' | 'lol-secundaria' | 'valorant';

/** Información pública de un miembro de Discord (nombre + avatar del CDN). */
export interface InfoMiembroDiscord {
  nombre: string;
  avatarUrl: string;
}

/** Rango de LoL serializado (mismo formato que el leaderboard del portal). */
export interface RangoLolJson {
  tier: string | null;
  division: string | null;
  leaguePoints: number;
  wins: number;
  losses: number;
  /** Rango legible congelado (p. ej. `Oro II · 45 LP`; `Sin clasificar` si no hay tier). */
  rank: string;
}

/** Rango de VALORANT guardado en `valorant_rank_state`. */
export interface RangoValorantJson {
  tier: string;
  rankTier: number;
  /** Etiqueta legible para la UI (el tier guardado; `Sin rango` si no hay). */
  etiqueta: string;
}

/** Cuenta de un perfil tal cual viaja al JSON público (sin PUIDs internos). */
export interface CuentaPerfilJson {
  clave: ClaveCuentaPerfil;
  juego: 'lol' | 'valorant';
  riotId: string;
  etiquetaCuenta: 'principal' | 'secundaria';
  rango: {
    solo: RangoLolJson | null;
    flex: RangoLolJson | null;
    valorant: RangoValorantJson | null;
  };
}

/** Tarjeta pública de un miembro (vista principal `/perfiles`). */
export interface MiembroPerfilJson {
  discordId: string;
  nombre: string;
  avatarUrl: string;
  /** Descripción general saneada (`linked_users.profile_bio`); null si no hay. */
  bio: string | null;
  cuentas: CuentaPerfilJson[];
}

/** Campeón del Top 3 de maestría (arte oficial de Data Dragon). */
export interface TopCampeonJson {
  championId: number;
  nombre: string;
  nivel: number;
  puntos: number;
  /** Icono oficial de Data Dragon; null si el catálogo no estaba disponible. */
  imageUrl: string | null;
}

/** Agente del Top 3 más jugados (retrato oficial de valorant-api.com). */
export interface TopAgenteJson {
  nombre: string;
  partidas: number;
  /** Retrato oficial `displayIcon`; null si el catálogo no estaba disponible. */
  imageUrl: string | null;
}

/** Top 3 por cuenta: campeones (LoL) o agentes (VALORANT). */
export type Top3Json =
  | { tipo: 'campeones'; campeones: TopCampeonJson[] }
  | { tipo: 'agentes'; agentes: TopAgenteJson[] };

/** Partida de LoL del historial guardado (`match_reports`). */
export interface PartidaLoLJson {
  matchId: string;
  queueId: number | null;
  championId: number | null;
  /** Nombre del campeón (catálogo Data Dragon); null si no se pudo resolver. */
  championNombre: string | null;
  win: boolean;
  playedAt: number | null;
}

/** Partida de VALORANT del historial guardado (`valorant_match_reports`). */
export interface PartidaValorantJson {
  matchId: string;
  map: string;
  mode: string;
  agent: string;
  kills: number;
  deaths: number;
  assists: number;
  acs: number;
  won: boolean;
  playedAt: number | null;
}

/** Historial paginado de una cuenta (solo la cuenta seleccionada del detalle). */
export interface HistorialJson {
  juego: 'lol' | 'valorant';
  partidas: PartidaLoLJson[] | PartidaValorantJson[];
  total: number;
  pagina: number;
  limite: number;
  totalPaginas: number;
}

/** Cuenta interna con el PUID efectivo (no viaja al JSON público). */
interface CuentaPerfilInterna extends CuentaPerfilJson {
  puuid: string | null;
}

// ── Guards de vinculación (mismas reglas que `/perfil` y el poller) ─────────

/** ¿El miembro tiene cuenta LoL Principal válida (`puuid`/`game_name`/`tag_line`)? */
export function tieneCuentaLolPrincipal(cuenta: LinkedAccount): boolean {
  return cuenta.puuid !== null && cuenta.gameName !== null && cuenta.tagLine !== null;
}

/** ¿El miembro tiene cuenta LoL Secundaria válida (`lol_secondary_*`)? */
export function tieneCuentaLolSecundaria(cuenta: LinkedAccount): boolean {
  return (
    cuenta.lolSecondaryPuuid !== null &&
    cuenta.lolSecondaryGameName !== null &&
    cuenta.lolSecondaryTagLine !== null
  );
}

/**
 * ¿El miembro tiene cuenta de VALORANT vinculada? Misma regla que
 * `ProfileService.getGameProfile`: opt-in del poller (`valorant_enabled`) o
 * cuenta propia (`valorant_riot_id`).
 */
export function tieneCuentaValorant(cuenta: LinkedAccount): boolean {
  return cuenta.valorantEnabled === true || cuenta.valorantRiotId !== null;
}

/**
 * Riot ID efectivo de VALORANT: `valorant_riot_id` (cuenta propia) con
 * fallback a la cuenta principal de LoL (`juego: ambos`, Riot ID universal);
 * null si no hay ninguna identidad utilizable.
 */
export function riotIdValorant(cuenta: LinkedAccount): string | null {
  if (cuenta.valorantRiotId) return cuenta.valorantRiotId;
  if (cuenta.gameName && cuenta.tagLine) return `${cuenta.gameName}#${cuenta.tagLine}`;
  return null;
}

// ── Construcción de cuentas de un miembro (compartida lista y detalle) ─────

/** Serializa un `RankSnapshot` de `rank_state` al JSON público (null = sin fila). */
export function serializarRangoLol(rank: RankSnapshot | null): RangoLolJson | null {
  if (!rank) return null;
  return {
    tier: rank.tier,
    division: rank.division,
    leaguePoints: rank.leaguePoints,
    wins: rank.wins,
    losses: rank.losses,
    rank: formatRank(rank),
  };
}

/**
 * Cuentas públicas de un miembro en orden estable: LoL Principal → LoL
 * Secundaria → VALORANT. Cada cuenta incluye su rango actual desde
 * `rank_state` (SoloQ/Flex, por PUID) o `valorant_rank_state` (por PUID
 * efectivo de VALORANT).
 */
export function construirCuentasDeMiembro(
  cuenta: LinkedAccount,
  ranksPorPuuid: Map<string, { solo: RankSnapshot | null; flex: RankSnapshot | null }>,
  rankValorantPorPuuid: Map<string, { tier: string; rankTier: number } | null>,
): CuentaPerfilInterna[] {
  const cuentas: CuentaPerfilInterna[] = [];

  if (tieneCuentaLolPrincipal(cuenta)) {
    const puuid = cuenta.puuid as string;
    const ranks = ranksPorPuuid.get(puuid) ?? { solo: null, flex: null };
    cuentas.push({
      clave: 'lol-principal',
      juego: 'lol',
      riotId: `${cuenta.gameName}#${cuenta.tagLine}`,
      etiquetaCuenta: 'principal',
      puuid,
      rango: {
        solo: serializarRangoLol(ranks.solo),
        flex: serializarRangoLol(ranks.flex),
        valorant: null,
      },
    });
  }

  if (tieneCuentaLolSecundaria(cuenta)) {
    const puuid = cuenta.lolSecondaryPuuid as string;
    const ranks = ranksPorPuuid.get(puuid) ?? { solo: null, flex: null };
    cuentas.push({
      clave: 'lol-secundaria',
      juego: 'lol',
      riotId: `${cuenta.lolSecondaryGameName}#${cuenta.lolSecondaryTagLine}`,
      etiquetaCuenta: 'secundaria',
      puuid,
      rango: {
        solo: serializarRangoLol(ranks.solo),
        flex: serializarRangoLol(ranks.flex),
        valorant: null,
      },
    });
  }

  if (tieneCuentaValorant(cuenta)) {
    const riotId = riotIdValorant(cuenta);
    if (riotId) {
      const puuid = cuenta.valorantPuuid ?? cuenta.puuid;
      const estado = puuid ? rankValorantPorPuuid.get(puuid) ?? null : null;
      cuentas.push({
        clave: 'valorant',
        juego: 'valorant',
        riotId,
        etiquetaCuenta: 'principal',
        puuid,
        rango: {
          solo: null,
          flex: null,
          valorant: estado
            ? { tier: estado.tier, rankTier: estado.rankTier, etiqueta: estado.tier }
            : null,
        },
      });
    }
  }

  return cuentas;
}

/** Quita el PUID interno antes de enviar la cuenta al JSON público. */
function serializarCuenta(cuenta: CuentaPerfilInterna): CuentaPerfilJson {
  return {
    clave: cuenta.clave,
    juego: cuenta.juego,
    riotId: cuenta.riotId,
    etiquetaCuenta: cuenta.etiquetaCuenta,
    rango: cuenta.rango,
  };
}

// ── Información de miembros de Discord (avatar + nombre) ───────────────────

/** TTL de la caché en memoria del mapa de miembros del guild (60 s). */
const MIEMBROS_TTL_MS = 60_000;

/** Caché en memoria del mapa discordId → información pública del miembro. */
let miembrosCache: { mapa: Map<string, InfoMiembroDiscord>; expiraEn: number } | null = null;

/** Información de respaldo cuando el cliente de Discord no está disponible. */
export function infoMiembroFallback(discordId: string): InfoMiembroDiscord {
  return {
    nombre: `Miembro ${discordId.slice(-4)}`,
    avatarUrl: discordAvatarUrl(discordId, null),
  };
}

/**
 * Mapa `discordId → { nombre, avatarUrl }` de los miembros del guild, resuelto
 * desde el cliente de Discord (cacheado 60 s en memoria). Nunca lanza: sin
 * cliente o con cualquier fallo de Discord devuelve el mapa disponible (vacío
 * si no hay nada), y las tarjetas caen al fallback determinista.
 */
async function construirMapaMiembros(ctx: WebContext): Promise<Map<string, InfoMiembroDiscord>> {
  const ahora = Date.now();
  if (miembrosCache && miembrosCache.expiraEn > ahora) return miembrosCache.mapa;

  const mapa = new Map<string, InfoMiembroDiscord>();
  const client = ctx.client;
  if (client) {
    try {
      const guild = await client.guilds.fetch(ctx.config.discordGuildId);
      const miembros = await fetchGuildMembersOnce(guild);
      const fuente = miembros ?? guild.members.cache;
      for (const miembro of fuente.values()) {
        mapa.set(miembro.id, {
          nombre: miembro.displayName ?? miembro.user.username,
          avatarUrl: miembro.displayAvatarURL(),
        });
      }
    } catch (error) {
      logger.debug('No se pudo resolver la información de miembros de Discord para los perfiles', {
        error,
      });
    }
  }
  miembrosCache = { mapa, expiraEn: ahora + MIEMBROS_TTL_MS };
  return mapa;
}

// ── Carga de datos compartida (lista y detalle) ─────────────────────────────

/** Rangos LoL + VALORANT + miembros necesarios para construir tarjetas. */
export interface DatosPerfiles {
  cuentas: LinkedAccount[];
  /** SoloQ + Flex de `rank_state` indexados por PUID (cuentas principales y secundarias). */
  ranksPorPuuid: Map<string, { solo: RankSnapshot | null; flex: RankSnapshot | null }>;
  /** Estado de `valorant_rank_state` indexado por PUID efectivo de VALORANT. */
  rankValorantPorPuuid: Map<string, { tier: string; rankTier: number } | null>;
  miembros: Map<string, InfoMiembroDiscord>;
}

/**
 * Carga una sola vez los datos que consumen la lista y el detalle: todas las
 * filas de `linked_users`, los rangos SoloQ/Flex de `rank_state`, el estado de
 * `valorant_rank_state` de cada PUID efectivo de VALORANT y el mapa de
 * miembros de Discord. Los fallos parciales degradan (listas vacías) sin romper
 * la respuesta pública.
 */
export async function cargarDatosPerfiles(ctx: WebContext): Promise<DatosPerfiles> {
  const { database } = ctx.services;

  const [cuentas, ranksSolo, ranksFlex, miembros] = await Promise.all([
    database.listAllLinkedAccounts(),
    database.listRankStates(RANKED_QUEUES[0].type).catch(() => [] as RankSnapshot[]),
    database.listRankStates(RANKED_QUEUES[1].type).catch(() => [] as RankSnapshot[]),
    construirMapaMiembros(ctx),
  ]);

  const soloPorPuuid = new Map(ranksSolo.map((rank) => [rank.puuid, rank]));
  const flexPorPuuid = new Map(ranksFlex.map((rank) => [rank.puuid, rank]));
  const ranksPorPuuid = new Map<
    string,
    { solo: RankSnapshot | null; flex: RankSnapshot | null }
  >();
  for (const puuid of new Set([...soloPorPuuid.keys(), ...flexPorPuuid.keys()])) {
    ranksPorPuuid.set(puuid, { solo: soloPorPuuid.get(puuid) ?? null, flex: flexPorPuuid.get(puuid) ?? null });
  }

  // PUIDs efectivos de VALORANT únicos de las cuentas con vínculo activado.
  const puidsValorant = [
    ...new Set(
      cuentas
        .filter((cuenta) => tieneCuentaValorant(cuenta))
        .map((cuenta) => cuenta.valorantPuuid ?? cuenta.puuid)
        .filter((puuid): puuid is string => puuid !== null),
    ),
  ];
  const estadosValorant = await Promise.all(
    puidsValorant.map((puuid) =>
      database.getValorantRankState(puuid).catch(() => null),
    ),
  );
  const rankValorantPorPuuid = new Map<string, { tier: string; rankTier: number } | null>();
  puidsValorant.forEach((puuid, indice) => {
    const estado = estadosValorant[indice];
    rankValorantPorPuuid.set(puuid, estado ? { tier: estado.tier, rankTier: estado.rankTier } : null);
  });

  return { cuentas, ranksPorPuuid, rankValorantPorPuuid, miembros };
}

// ── Lista pública: GET /api/profiles ────────────────────────────────────────

/** Filtro de la lista: búsqueda (`q`) y juego (`lol` | `valorant`). */
export interface FiltroPerfiles {
  /** Texto de búsqueda (se normaliza internamente con `normalizeLookup`); vacío = sin filtro. */
  q: string;
  /** null = todos los juegos. */
  juego: 'lol' | 'valorant' | null;
}

/**
 * Construye las tarjetas públicas de la lista aplicando el filtro `q` (nombre
 * de Discord + Riot IDs de todas las cuentas, normalizado) y `juego`. Es una
 * función pura: la prueban las unitarias con datos falsos.
 */
export function construirListaPerfiles(
  datos: DatosPerfiles,
  filtro: FiltroPerfiles,
): MiembroPerfilJson[] {
  const perfiles: MiembroPerfilJson[] = [];
  for (const cuenta of datos.cuentas) {
    const cuentasJson = construirCuentasDeMiembro(
      cuenta,
      datos.ranksPorPuuid,
      datos.rankValorantPorPuuid,
    ).map(serializarCuenta);

    // Filtro por juego: el miembro debe tener al menos una cuenta de ese juego.
    if (filtro.juego !== null) {
      const tieneJuego = cuentasJson.some((item) => item.juego === filtro.juego);
      if (!tieneJuego) continue;
    }

    const info = datos.miembros.get(cuenta.discordId) ?? infoMiembroFallback(cuenta.discordId);

    // Filtro de búsqueda: nombre de Discord o cualquier Riot ID vinculado.
    // `q` se normaliza aquí (idempotente) para que la función sea robusta
    // aunque el llamador no haya normalizado antes.
    if (filtro.q) {
      const aguja = normalizeLookup(filtro.q);
      if (!aguja) continue;
      const haystack = normalizeLookup(
        [info.nombre, ...cuentasJson.map((item) => item.riotId)].join(' '),
      );
      if (!haystack.includes(aguja)) continue;
    }

    perfiles.push({
      discordId: cuenta.discordId,
      nombre: info.nombre,
      avatarUrl: info.avatarUrl,
      bio: cuenta.profileBio,
      cuentas: cuentasJson,
    });
  }
  return perfiles;
}

/** `GET /api/profiles`: listado público de miembros con cuentas vinculadas. */
export async function handleProfilesList(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const q = (url.searchParams.get('q') ?? '').trim();
  const juegoParam = (url.searchParams.get('juego') ?? '').trim();

  let juego: 'lol' | 'valorant' | null = null;
  if (juegoParam) {
    if (juegoParam !== 'lol' && juegoParam !== 'valorant') {
      throw new HttpError(
        400,
        'juego_invalido',
        'El filtro "juego" solo admite los valores "lol" o "valorant".',
      );
    }
    juego = juegoParam;
  }

  const datos = await cargarDatosPerfiles(ctx);
  const perfiles = construirListaPerfiles(datos, {
    q: q ? normalizeLookup(q) : '',
    juego,
  });

  sendJson(res, 200, {
    updatedAt: new Date().toISOString(),
    perfiles,
  });
}

// ── Detalle público: GET /api/profiles/:discordId ───────────────────────────

/**
 * Top 3 de campeones por maestría de una cuenta LoL: `champion-mastery/v4`
 * (el `RiotService.getTopMasteries` ya cachea en memoria + `api_cache` de
 * Neon) cruzado con el catálogo oficial de Data Dragon (iconos). Devuelve
 * `null` si cualquier fuente falla: la tarjeta degrada sin romper el perfil.
 */
export async function top3CampeonesMaestria(
  ctx: WebContext,
  puuid: string,
): Promise<TopCampeonJson[] | null> {
  try {
    const [masteries, catalog] = await Promise.all([
      ctx.services.riot.getTopMasteries(puuid, 3),
      ctx.services.ddragon.getChampionCatalog(),
    ]);
    return masteries.slice(0, 3).map((mastery) => {
      const champion = catalog.byKey.get(mastery.championId);
      return {
        championId: mastery.championId,
        nombre: champion?.name ?? `Campeón #${mastery.championId}`,
        nivel: mastery.championLevel,
        puntos: mastery.championPoints,
        imageUrl: champion?.iconUrl ?? null,
      };
    });
  } catch (error) {
    logger.warn('No se pudo consultar el Top 3 de maestría para el perfil público', {
      puuid: puuid.slice(0, 12),
      error,
    });
    return null;
  }
}

/**
 * Top 3 de agentes más jugados de la cuenta de VALORANT: historial guardado en
 * Neon (`valorant_match_reports`, con fallback al historial reciente de
 * HenrikDev dentro de `ProfileService.getValorantTopAgentes`) + retratos
 * oficiales de valorant-api.com. Devuelve `[]` si no hay datos.
 */
export async function top3AgentesValorant(
  ctx: WebContext,
  cuenta: LinkedAccount,
): Promise<TopAgenteJson[]> {
  try {
    const agentes = await ctx.services.profiles.getValorantTopAgentes(cuenta, 3, true);
    return agentes.map((agente) => ({
      nombre: agente.nombre,
      partidas: agente.partidas,
      imageUrl: agente.iconoUrl,
    }));
  } catch (error) {
    logger.warn('No se pudo consultar el Top 3 de agentes para el perfil público', {
      discordId: cuenta.discordId,
      error,
    });
    return [];
  }
}

/** Historial vacío consistente (degradación limpia ante fallos de Neon). */
function historialVacio(juego: 'lol' | 'valorant', pagina: number, limite: number): HistorialJson {
  return {
    juego,
    partidas: [],
    total: 0,
    pagina,
    limite,
    totalPaginas: 1,
  };
}

/**
 * Historial paginado de UNA cuenta desde Neon: LoL (`match_reports`) o
 * VALORANT (`valorant_match_reports`), más recientes primero. Ante cualquier
 * fallo responde un historial vacío (la API pública nunca rompe por esto).
 */
export async function construirHistorialCuenta(
  ctx: WebContext,
  cuenta: CuentaPerfilInterna,
  pagina: number,
  limite: number,
): Promise<HistorialJson> {
  if (!cuenta.puuid) return historialVacio(cuenta.juego, pagina, limite);
  const offset = (pagina - 1) * limite;
  const { database } = ctx.services;

  if (cuenta.juego === 'lol') {
    try {
      const [{ partidas, total }, catalog] = await Promise.all([
        database.listMatchHistoryPaginado(cuenta.puuid, limite, offset),
        ctx.services.ddragon.getChampionCatalog().catch(() => null),
      ]);
      return {
        juego: 'lol',
        partidas: partidas.map((partida) => ({
          matchId: partida.matchId,
          queueId: partida.queueId,
          championId: partida.championId,
          championNombre:
            partida.championId !== null
              ? catalog?.byKey.get(partida.championId)?.name ?? null
              : null,
          win: partida.win === true,
          playedAt: partida.playedAt,
        })),
        total,
        pagina,
        limite,
        totalPaginas: Math.max(1, Math.ceil(total / limite)),
      };
    } catch (error) {
      logger.warn('No se pudo leer el historial de LoL para el perfil público', { error });
      return historialVacio('lol', pagina, limite);
    }
  }

  try {
    const { partidas, total } = await database.listValorantMatchHistoryPaginado(
      cuenta.puuid,
      limite,
      offset,
    );
    return {
      juego: 'valorant',
      partidas: partidas.map((partida) => ({
        matchId: partida.matchId,
        map: partida.map,
        mode: partida.mode,
        agent: partida.agent,
        kills: partida.kills,
        deaths: partida.deaths,
        assists: partida.assists,
        acs: partida.acs,
        won: partida.won,
        playedAt: partida.playedAt,
      })),
      total,
      pagina,
      limite,
      totalPaginas: Math.max(1, Math.ceil(total / limite)),
    };
  } catch (error) {
    logger.warn('No se pudo leer el historial de VALORANT para el perfil público', { error });
    return historialVacio('valorant', pagina, limite);
  }
}

/** Entero de querystring acotado (default si falta o es inválido). */
function enteroParametro(valor: string | null, defecto: number, minimo: number, maximo: number): number {
  if (valor === null || valor.trim() === '') return defecto;
  const numero = Number(valor);
  if (!Number.isFinite(numero)) return defecto;
  return Math.min(maximo, Math.max(minimo, Math.trunc(numero)));
}

/** `GET /api/profiles/:discordId`: perfil completo de un miembro (público). */
export async function handleProfilesDetail(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
  discordIdSegmento: string,
): Promise<void> {
  const discordId = decodeURIComponent(discordIdSegmento).trim();
  if (!/^\d{17,20}$/.test(discordId)) {
    throw new HttpError(400, 'discord_id_invalido', 'El id de Discord del perfil no es válido.');
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const cuentaParam = (url.searchParams.get('cuenta') ?? '').trim();
  const pagina = enteroParametro(url.searchParams.get('pagina'), 1, 1, 10_000);
  const limite = enteroParametro(url.searchParams.get('limite'), 10, 1, 50);

  const cuentaBase = await ctx.services.database.getLinkedAccountByDiscordId(discordId);
  if (!cuentaBase) {
    throw new HttpError(
      404,
      'perfil_no_encontrado',
      'Ese miembro no tiene ninguna cuenta de Riot vinculada.',
    );
  }

  const datos = await cargarDatosPerfiles(ctx);
  const cuentas = construirCuentasDeMiembro(
    cuentaBase,
    datos.ranksPorPuuid,
    datos.rankValorantPorPuuid,
  );
  if (cuentas.length === 0) {
    throw new HttpError(
      404,
      'perfil_no_encontrado',
      'Ese miembro no tiene ninguna cuenta de Riot vinculada.',
    );
  }

  const seleccion = cuentaParam
    ? cuentas.find((cuenta) => cuenta.clave === cuentaParam)
    : cuentas[0];
  if (!seleccion) {
    throw new HttpError(
      400,
      'cuenta_invalida',
      'La cuenta seleccionada no existe en este perfil (usa lol-principal, lol-secundaria o valorant).',
    );
  }

  const info = datos.miembros.get(discordId) ?? infoMiembroFallback(discordId);

  const cuentasJson = await Promise.all(
    cuentas.map(async (cuenta) => {
      const top3: Top3Json | null =
        cuenta.juego === 'lol'
          ? cuenta.puuid
            ? { tipo: 'campeones', campeones: (await top3CampeonesMaestria(ctx, cuenta.puuid)) ?? [] }
            : null
          : { tipo: 'agentes', agentes: await top3AgentesValorant(ctx, cuentaBase) };
      const historial =
        cuenta.clave === seleccion.clave
          ? await construirHistorialCuenta(ctx, cuenta, pagina, limite)
          : null;
      return { ...serializarCuenta(cuenta), top3, historial };
    }),
  );

  sendJson(res, 200, {
    discordId,
    usuario: { nombre: info.nombre, avatarUrl: info.avatarUrl },
    bio: cuentaBase.profileBio,
    cuentaSeleccionada: seleccion.clave,
    cuentas: cuentasJson,
  });
}

// ── Bio del perfil: POST /api/profiles/bio (protegido) ─────────────────────

/**
 * `POST /api/profiles/bio`: el usuario autenticado actualiza SU PROPIA
 * descripción general del perfil comunitario. El texto se sanea con
 * `sanearDescripcionPerfil` (sin menciones/URLs/Markdown, máx. 280
 * caracteres); `bio: null` o texto vacío la deja sin descripción. Requiere
 * tener una cuenta vinculada (la fila de `linked_users`).
 */
export async function handleProfileBioUpdate(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const session = requireSession(ctx, req);
  const body = await readJsonBody(req);

  if (!('bio' in body)) {
    throw new HttpError(400, 'bio_invalida', 'Se esperaba el campo "bio" (texto o null).');
  }
  const crudo = body.bio;
  if (crudo !== null && typeof crudo !== 'string') {
    throw new HttpError(400, 'bio_invalida', 'El campo "bio" debe ser un texto o null.');
  }

  const cuenta = await ctx.services.database
    .getLinkedAccountByDiscordId(session.sub)
    .catch(() => null);
  if (!cuenta) {
    throw new HttpError(
      404,
      'sin_vinculo',
      'No tienes ninguna cuenta de Riot vinculada; usa /vincular antes de editar tu descripción.',
    );
  }

  const bio = crudo === null ? null : sanearDescripcionPerfil(crudo);
  await ctx.services.database.updateProfileBio(session.sub, bio);
  logger.info('Descripción del perfil comunitario actualizada desde el portal web', {
    discordId: session.sub,
    longitud: bio?.length ?? 0,
  });
  sendJson(res, 200, { ok: true, bio });
}