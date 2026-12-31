import { logger } from '../../utils/logger.js';

/**
 * Catálogo OFICIAL de agentes de VALORANT (valorant-api.com) para la
 * dirección de arte de las crónicas y los reportes de VALORANT:
 *
 * - `full` (arte completo/lista de carta): portada de la tarjeta del foro.
 * - `displayIcon` (retrato oficial): `setThumbnail` del embed de reporte en
 *   `#reportes-valorant` (retrato de Neon, Clove, Hush, etc.).
 *
 * RESILIENCIA: la lista completa de agentes jugables se cachea EN MEMORIA 24 h
 * (los agentes cambian pocas veces); las peticiones concurrentes comparten una
 * única promesa en vuelo. Cualquier fallo (red, 4xx/5xx, forma inesperada) se
 * loguea en DEBUG y devuelve null: la dirección de arte continúa solo con el
 * nombre del agente y el embed se publica sin retrato. Nunca lanza.
 */

/** Endpoint oficial de agentes jugables de valorant-api.com (en inglés). */
const VALORANT_API_AGENTS_URL =
  'https://valorant-api.com/v1/agents?isPlayableCharacter=true&language=en-US';

/** La lista de agentes se cachea 24 h (cambian solo al lanzar agentes nuevos). */
const AGENTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Presupuesto de tiempo de la descarga del catálogo (ms). */
const AGENTS_TIMEOUT_MS = 10_000;

/** Agente tal como lo devuelve valorant-api.com. */
interface ValorantApiAgent {
  displayName?: string;
  description?: string;
  /** Retrato oficial del agente (thumbnail del embed de reporte). */
  displayIcon?: string | null;
  /** Arte completo (lista de carta) del agente para portadas de crónicas. */
  artwork?: string | null;
}

interface ValorantApiAgentsResponse {
  data?: ValorantApiAgent[];
}

/** Información visual oficial de un agente (descripción + arte). */
export interface ValorantAgentInfo {
  /** Descripción oficial (lore, valorant-api.com); null si no viene. */
  descripcion: string | null;
  /** Retrato oficial `displayIcon` (URL https); null si no viene. */
  displayIcon: string | null;
  /** Arte completo `artwork` (URL https) para portadas de crónicas; null si no viene. */
  artwork: string | null;
}

/** Caché en memoria: nombre normalizado → información oficial del agente. */
let cache: { agentes: Map<string, ValorantAgentInfo>; expiraEn: number } | null = null;

/** Petición en vuelo (comparte la respuesta entre llamadas concurrentes). */
let inFlight: Promise<Map<string, ValorantAgentInfo>> | null = null;

/** Normaliza un nombre de agente: minúsculas y sin caracteres no alfabéticos. */
function normalizarNombreAgente(nombre: string): string {
  return nombre.toLowerCase().replace(/[^a-z]/g, '');
}

/** Descarga y mapea el catálogo oficial de agentes jugables. */
async function cargarAgentes(): Promise<Map<string, ValorantAgentInfo>> {
  const response = await fetch(VALORANT_API_AGENTS_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(AGENTS_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`valorant-api.com respondió HTTP ${response.status}`);
  }
  const body = (await response.json()) as ValorantApiAgentsResponse;
  const agentes = new Map<string, ValorantAgentInfo>();
  for (const agente of body.data ?? []) {
    const nombre = agente.displayName?.trim();
    if (!nombre) continue;
    const descripcion = agente.description?.trim() ?? null;
    const displayIcon =
      typeof agente.displayIcon === 'string' && agente.displayIcon.startsWith('https://')
        ? agente.displayIcon
        : null;
    // El campo 'artwork' es el arte completo de la lista de cartas
    const artwork =
      typeof agente.artwork === 'string' && agente.artwork.startsWith('https://')
        ? agente.artwork
        : null;
    agentes.set(normalizarNombreAgente(nombre), {
      descripcion,
      displayIcon,
      artwork,
    });
  }
  if (agentes.size === 0) {
    throw new Error('valorant-api.com devolvió un catálogo de agentes vacío');
  }
  return agentes;
}

/** Devuelve el catálogo cacheado (o lo carga una única vez). */
async function obtenerAgentes(): Promise<Map<string, ValorantAgentInfo>> {
  const ahora = Date.now();
  if (cache && cache.expiraEn > ahora) return cache.agentes;
  if (!inFlight) {
    inFlight = cargarAgentes()
      .then((agentes) => {
        cache = { agentes, expiraEn: Date.now() + AGENTS_CACHE_TTL_MS };
        return agentes;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/**
 * Información oficial completa de un agente (valorant-api.com): descripción
 * (lore) + arte. Devuelve null si el catálogo no está disponible o el agente
 * es desconocido. Cada campo puede venir null individualmente. Nunca lanza.
 */
export async function getValorantAgentInfo(
  agentName: string,
): Promise<ValorantAgentInfo | null> {
  const clave = normalizarNombreAgente(agentName);
  if (!clave) return null;
  try {
    const agentes = await obtenerAgentes();
    return agentes.get(clave) ?? null;
  } catch (error) {
    logger.debug(
      '[valorant-cronica] no se pudo cargar el catálogo oficial de agentes (valorant-api.com); se continúa sin información oficial',
      { error },
    );
    return null;
  }
}

/**
 * Descripción oficial de un agente de VALORANT (valorant-api.com); null si el
 * catálogo no está disponible, el agente es desconocido o no tiene descripción:
 * la dirección de arte continúa solo con el nombre del agente. Nunca lanza.
 */
export async function getValorantAgentOfficialDescription(
  agentName: string,
): Promise<string | null> {
  const info = await getValorantAgentInfo(agentName);
  return info?.descripcion ?? null;
}

/**
 * Retrato oficial del agente (`displayIcon` de valorant-api.com) para el
 * `setThumbnail` del embed de `#reportes-valorant`; null si el catálogo no
 * está disponible, el agente es desconocido o no trae retrato (el embed se
 * publica sin thumbnail). Nunca lanza.
 */
export async function getValorantAgentDisplayIcon(
  agentName: string,
): Promise<string | null> {
  const info = await getValorantAgentInfo(agentName);
  return info?.displayIcon ?? null;
}

/**
 * Arte oficial completo del agente (`artwork` de valorant-api.com) para
 * portadas de crónicas; null si el catálogo no está disponible, el agente es
 * desconocido o no trae arte. Nunca lanza.
 */
export async function getValorantAgentArtwork(agentName: string): Promise<string | null> {
  const info = await getValorantAgentInfo(agentName);
  return info?.artwork ?? null;
}