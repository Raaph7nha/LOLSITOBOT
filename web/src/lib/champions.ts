/**
 * Catálogo de campeones desde Data Dragon (CDN público, sin API key). Se
 * carga una sola vez por sesión: versión más reciente descubierta en caliente
 * con fallback a 14.24.1, nombres en español + inglés (el backend guarda el
 * nombre canónico en es_ES vía su `ddragonService`, así que la resolución por
 * nombre hispanohablante es la ruta principal).
 */

const DDRAGON_BASE = 'https://ddragon.leagueoflegends.com';
const FALLBACK_VERSION = '14.24.1';

export interface ChampionEntry {
  /** Id de Data Dragon (nombre de archivo del icono), p. ej. `Kaisa`. */
  id: string;
  /** Clave numérica como string. */
  key: string;
  /** Nombre en español (nombre canónico que guarda el backend). */
  name: string;
  /** Nombre en inglés (alias de búsqueda). */
  alias: string | null;
  /** URL del retrato cuadrado del campeón. */
  iconUrl: string;
}

export interface ChampionCatalog {
  version: string;
  champions: ChampionEntry[];
  byNormalizedName: Map<string, ChampionEntry>;
}

interface DdragonChampionRaw {
  id: string;
  key: string;
  name: string;
  image: { full: string };
}

interface DdragonChampionList {
  data: Record<string, DdragonChampionRaw>;
}

/** Sin tildes, minúsculas y solo letras/números (idéntico al backend). */
export function normalizeLookup(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Data Dragon respondió HTTP ${response.status}`);
  return (await response.json()) as T;
}

let catalogPromise: Promise<ChampionCatalog> | null = null;

/** Carga (y memoiza) el catálogo completo de campeones. */
export function loadChampionCatalog(): Promise<ChampionCatalog> {
  if (!catalogPromise) {
    catalogPromise = buildCatalog().catch((error: unknown) => {
      catalogPromise = null;
      throw error;
    });
  }
  return catalogPromise;
}

async function buildCatalog(): Promise<ChampionCatalog> {
  let version = FALLBACK_VERSION;
  try {
    const versions = await fetchJson<string[]>(`${DDRAGON_BASE}/api/versions.json`);
    const latest = versions[0];
    if (latest) version = latest;
  } catch {
    // Sin versión descubierta se usa el fallback conocido (14.24.1).
  }

  const [es, en] = await Promise.all([
    fetchJson<DdragonChampionList>(`${DDRAGON_BASE}/cdn/${version}/data/es_ES/champion.json`),
    fetchJson<DdragonChampionList>(`${DDRAGON_BASE}/cdn/${version}/data/en_US/champion.json`).catch(
      () => null,
    ),
  ]);

  const champions: ChampionEntry[] = [];
  const byNormalizedName = new Map<string, ChampionEntry>();

  const indexAlias = (entry: ChampionEntry, alias: string | null | undefined): void => {
    if (!alias) return;
    const normalized = normalizeLookup(alias);
    if (normalized && !byNormalizedName.has(normalized)) {
      byNormalizedName.set(normalized, entry);
    }
  };

  for (const raw of Object.values(es.data)) {
    const entry: ChampionEntry = {
      id: raw.id,
      key: raw.key,
      name: raw.name,
      alias: en?.data[raw.id]?.name ?? null,
      iconUrl: `${DDRAGON_BASE}/cdn/${version}/img/champion/${raw.image.full}`,
    };
    champions.push(entry);
    indexAlias(entry, raw.name);
    indexAlias(entry, raw.id);
    indexAlias(entry, entry.alias);
    // Alias del primer token (p. ej. "Nunu y Willump" → "Nunu") como red de
    // seguridad; nunca pisa un nombre completo ya indexado.
    const firstToken = raw.name.split(/[\s&]+/)[0];
    if (firstToken) indexAlias(entry, firstToken);
  }

  champions.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  return { version, champions, byNormalizedName };
}

/** Resuelve un nombre guardado por el backend a su ficha de Data Dragon. */
export function findChampion(
  catalog: ChampionCatalog | null,
  name: string | null | undefined,
): ChampionEntry | null {
  if (!catalog || !name) return null;
  const exact = catalog.byNormalizedName.get(normalizeLookup(name));
  if (exact) return exact;

  // Búsqueda laxa: subcadena única sobre los alias normalizados.
  const needle = normalizeLookup(name);
  if (needle.length < 3) return null;
  let match: ChampionEntry | null = null;
  for (const [alias, entry] of catalog.byNormalizedName) {
    if (alias.includes(needle) || needle.includes(alias)) {
      if (match && match !== entry) return null; // ambiguo → mejor null
      match = entry;
    }
  }
  return match;
}