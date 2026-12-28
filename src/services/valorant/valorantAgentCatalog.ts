import { logger } from '../../utils/logger.js';

/**
 * Catálogo OFICIAL de agentes de VALORANT (valorant-api.com) para la
 * dirección de arte de las crónicas: el nombre del agente + su descripción
 * oficial (lore) se pasan a Gemini (`GEMINI_TEXT_MODEL`) para que genere el
 * `imagePrompt` con la apariencia física EXACTA del personaje (rostro,
 * peinado, atuendo, paleta de colores, habilidades/energía) que luego renderiza
 * exclusivamente Cloudflare Workers AI.
 *
 * RESILIENCIA: la lista completa de agentes jugables se cachea EN MEMORIA 24 h
 * (los agentes cambian pocas veces); las peticiones concurrentes comparten una
 * única promesa en vuelo. Cualquier fallo (red, 4xx/5xx, forma inesperada) se
 * loguea en DEBUG y devuelve null: la dirección de arte continúa solo con el
 * nombre del agente. Nunca lanza.
 */

/** Endpoint oficial de agentes jugables de valorant-api.com (en inglés). */
const VALORANT_API_AGENTS_URL =
  'https://valorant-api.com/v1/agents?isPlayableCharacter=true&language=en-US';

/** La lista de agentes se cachea 24 h (cambian solo al lanzar agentes nuevos). */
const AGENTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Presupuesto de tiempo de la descarga del catálogo (ms). */
const AGENTS_TIMEOUT_MS = 10_000;

/**
 * Longitud máxima de la descripción oficial enviada a Gemini: el lore completo
 * es largo y solo se necesita como referencia fiel del diseño del personaje.
 */
const MAX_DESCRIPTION_LENGTH = 600;

/** Agente tal como lo devuelve valorant-api.com. */
interface ValorantApiAgent {
  displayName?: string;
  description?: string;
}

interface ValorantApiAgentsResponse {
  data?: ValorantApiAgent[];
}

/** Caché en memoria: nombre normalizado → descripción oficial. */
let cache: { agentes: Map<string, string>; expiraEn: number } | null = null;

/** Petición en vuelo (comparte la respuesta entre llamadas concurrentes). */
let inFlight: Promise<Map<string, string>> | null = null;

/** Normaliza un nombre de agente: minúsculas y sin caracteres no alfabéticos. */
function normalizarNombreAgente(nombre: string): string {
  return nombre.toLowerCase().replace(/[^a-z]/g, '');
}

/** Descarga y mapea el catálogo oficial de agentes jugables. */
async function cargarAgentes(): Promise<Map<string, string>> {
  const response = await fetch(VALORANT_API_AGENTS_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(AGENTS_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`valorant-api.com respondió HTTP ${response.status}`);
  }
  const body = (await response.json()) as ValorantApiAgentsResponse;
  const agentes = new Map<string, string>();
  for (const agente of body.data ?? []) {
    const nombre = agente.displayName?.trim();
    const descripcion = agente.description?.trim();
    if (!nombre || !descripcion) continue;
    agentes.set(normalizarNombreAgente(nombre), descripcion.slice(0, MAX_DESCRIPTION_LENGTH));
  }
  if (agentes.size === 0) {
    throw new Error('valorant-api.com devolvió un catálogo de agentes vacío');
  }
  return agentes;
}

/** Devuelve el catálogo cacheado (o lo carga una única vez). */
async function obtenerAgentes(): Promise<Map<string, string>> {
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
 * Descripción oficial de un agente de VALORANT (valorant-api.com), buscada por
 * nombre sin distinguir mayúsculas/espacios/acentos (los nombres de HenrikDev
 * como `Clove` o `Killjoy` coinciden con el `displayName` oficial). Devuelve
 * null si el catálogo no está disponible, el agente es desconocido o no tiene
 * descripción: la dirección de arte continúa solo con el nombre del agente.
 * Nunca lanza.
 */
export async function getValorantAgentOfficialDescription(
  agentName: string,
): Promise<string | null> {
  const clave = normalizarNombreAgente(agentName);
  if (!clave) return null;
  try {
    const agentes = await obtenerAgentes();
    return agentes.get(clave) ?? null;
  } catch (error) {
    logger.debug(
      '[valorant-cronica] no se pudo cargar el catálogo oficial de agentes (valorant-api.com); se continúa sin descripción oficial',
      { error },
    );
    return null;
  }
}