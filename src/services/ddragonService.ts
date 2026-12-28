import { CACHE_TTL } from '../config/constants.js';
import type { CacheService } from './cacheService.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { normalizeLookup } from '../utils/text.js';

const DDRAGON_BASE = 'https://ddragon.leagueoflegends.com';

interface DdragonChampionRaw {
  id: string;
  key: string;
  name: string;
  title: string;
  image: { full: string };
  tags?: string[];
}

interface DdragonChampionListResponse {
  data: Record<string, DdragonChampionRaw>;
}

/** Entrada de `championFull.json`: incluye el `blurb` (descripción oficial). */
interface DdragonChampionFullRaw {
  id: string;
  key: string;
  name: string;
  title: string;
  blurb?: string;
}

interface DdragonChampionFullResponse {
  data: Record<string, DdragonChampionFullRaw>;
}

interface DdragonItemRaw {
  name: string;
  image?: { full?: string };
}

interface DdragonItemListResponse {
  data: Record<string, DdragonItemRaw>;
}

interface DdragonSummonerSpellRaw {
  id: string;
  name: string;
  image: { full: string };
}

interface DdragonSummonerSpellResponse {
  data: Record<string, DdragonSummonerSpellRaw>;
}

interface DdragonRuneRaw {
  name: string;
  icon: string;
}

interface DdragonRuneTreeRaw {
  slots: Array<{ runes: DdragonRuneRaw[] }>;
}

export interface ChampionStatic {
  id: string;
  key: number;
  name: string;
  title: string;
  tags: string[];
  iconUrl: string;
  splashUrl: string;
  aliases: string[];
}

export interface ChampionCatalog {
  list: ChampionStatic[];
  byKey: Map<number, ChampionStatic>;
  byAlias: Map<string, ChampionStatic>;
}

export interface ItemStatic {
  id: number;
  name: string;
  iconUrl: string;
}

export interface SpellStatic {
  id: number;
  name: string;
  iconUrl: string;
}

export class DdragonError extends AppError {
  constructor(cause?: unknown) {
    super('No pude cargar los datos de Data Dragon. Inténtalo de nuevo en unos minutos.', { cause });
  }
}

/**
 * Cliente de Data Dragon. La versión y los catálogos se descubren en caliente y se
 * cachean en SQLite; los iconos se construyen con la versión activa del parche.
 */
export class DdragonService {
  private versionPromise: Promise<string> | null = null;
  private championCatalogPromise: Promise<ChampionCatalog> | null = null;
  private itemCatalogPromise: Promise<Map<number, ItemStatic>> | null = null;
  private spellCatalogPromise: Promise<Map<number, SpellStatic>> | null = null;
  private runeCatalogPromise: Promise<Map<string, string>> | null = null;
  /**
   * Memoización EN MEMORIA (no persistida en Neon) de `championFull.json` por
   * locale: el JSON es grande y solo se necesita para la dirección de arte de
   * las crónicas. Un fallo (404/timeout) se memoiza como `null` para no
   * reintentar en cada roast; un reinicio del proceso limpia la memoización.
   */
  private readonly championFullPorLocale = new Map<string, Promise<DdragonChampionFullResponse | null>>();

  constructor(
    private readonly cache: CacheService,
    private readonly locale: string = 'es_ES',
    private readonly cdnBase: string = DDRAGON_BASE,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  async getVersion(): Promise<string> {
    if (!this.versionPromise) {
      this.versionPromise = this.cache
        .getOrSet('ddragon:versions:v1', CACHE_TTL.ddragonVersionsSeconds, async () => {
          const versions = await this.fetchJson<string[]>('/api/versions.json');
          const latest = versions[0];
          if (!latest) throw new DdragonError();
          return latest;
        })
        .catch((error: unknown) => {
          this.versionPromise = null;
          throw error;
        });
    }
    return this.versionPromise;
  }

  async getChampionCatalog(): Promise<ChampionCatalog> {
    if (!this.championCatalogPromise) {
      this.championCatalogPromise = this.loadChampionCatalog().catch((error: unknown) => {
        this.championCatalogPromise = null;
        throw error;
      });
    }
    return this.championCatalogPromise;
  }

  private async loadChampionCatalog(): Promise<ChampionCatalog> {
    const version = await this.getVersion();
    const localized = await this.getRawChampions(version, this.locale);

    let ingles: DdragonChampionListResponse | null = null;
    if (this.locale !== 'en_US') {
      try {
        ingles = await this.getRawChampions(version, 'en_US');
      } catch (error) {
        // Los alias en inglés son una comodidad, no un requisito para que funcione el bot.
        logger.warn('No se pudieron cargar los alias de campeones en inglés', { error });
      }
    }

    const list: ChampionStatic[] = [];
    const byKey = new Map<number, ChampionStatic>();
    const byAlias = new Map<string, ChampionStatic>();

    for (const raw of Object.values(localized.data)) {
      const key = Number(raw.key);
      if (!Number.isFinite(key)) continue;

      const aliases = new Set<string>();
      for (const candidate of [raw.name, raw.id, ingles?.data[raw.id]?.name]) {
        if (!candidate) continue;
        const normalized = normalizeLookup(candidate);
        if (normalized.length > 0) aliases.add(normalized);
      }

      const champion: ChampionStatic = {
        id: raw.id,
        key,
        name: raw.name,
        title: raw.title,
        tags: raw.tags ?? [],
        iconUrl: `${this.cdnBase}/cdn/${version}/img/champion/${raw.image.full}`,
        splashUrl: `${this.cdnBase}/cdn/img/champion/splash/${raw.id}_0.jpg`,
        aliases: [...aliases],
      };

      list.push(champion);
      byKey.set(key, champion);
      for (const alias of aliases) {
        if (!byAlias.has(alias)) byAlias.set(alias, champion);
      }
    }

    return { list, byKey, byAlias };
  }

  private getRawChampions(
    version: string,
    locale: string,
  ): Promise<DdragonChampionListResponse> {
    return this.cache.getOrSet(
      `ddragon:champions:v1:${version}:${locale}`,
      CACHE_TTL.ddragonStaticSeconds,
      () =>
        this.fetchJson<DdragonChampionListResponse>(
          `/cdn/${version}/data/${locale}/champion.json`,
        ),
    );
  }

  /** Búsqueda exacta por nombre/id/alias; si no, prefijo o subcadena únicos. */
  async findChampion(query: string): Promise<ChampionStatic | undefined> {
    const catalog = await this.getChampionCatalog();
    const normalized = normalizeLookup(query);
    if (!normalized) return undefined;

    const exact = catalog.byAlias.get(normalized);
    if (exact) return exact;
    if (normalized.length < 3) return undefined;

    const prefixMatches = new Set<ChampionStatic>();
    const containsMatches = new Set<ChampionStatic>();
    for (const champion of catalog.list) {
      for (const alias of champion.aliases) {
        if (alias.startsWith(normalized)) prefixMatches.add(champion);
        else if (normalized.length >= 4 && alias.includes(normalized)) containsMatches.add(champion);
      }
    }

    const matches = prefixMatches.size > 0 ? prefixMatches : containsMatches;
    return matches.size === 1 ? [...matches][0] : undefined;
  }

  async suggestChampions(query: string, limit = 5): Promise<string[]> {
    const catalog = await this.getChampionCatalog();
    const normalized = normalizeLookup(query);
    if (!normalized) return [];

    const scores = new Map<ChampionStatic, number>();
    for (const champion of catalog.list) {
      for (const alias of champion.aliases) {
        let score: number | null = null;
        if (alias === normalized) score = 0;
        else if (alias.startsWith(normalized)) score = 1;
        else if (normalized.length >= 4 && alias.includes(normalized)) score = 2;
        if (score !== null) {
          const current = scores.get(champion);
          if (current === undefined || score < current) scores.set(champion, score);
        }
      }
    }

    return [...scores.entries()]
      .sort(([championA, scoreA], [championB, scoreB]) => {
        if (scoreA !== scoreB) return scoreA - scoreB;
        return championA.name.localeCompare(championB.name, 'es');
      })
      .slice(0, limit)
      .map(([champion]) => champion.name);
  }

  async getItemCatalog(): Promise<Map<number, ItemStatic>> {
    if (!this.itemCatalogPromise) {
      this.itemCatalogPromise = this.loadItemCatalog().catch((error: unknown) => {
        this.itemCatalogPromise = null;
        throw error;
      });
    }
    return this.itemCatalogPromise;
  }

  private async loadItemCatalog(): Promise<Map<number, ItemStatic>> {
    const version = await this.getVersion();
    const response = await this.cache.getOrSet(
      `ddragon:items:v1:${version}:${this.locale}`,
      CACHE_TTL.ddragonStaticSeconds,
      () =>
        this.fetchJson<DdragonItemListResponse>(
          `/cdn/${version}/data/${this.locale}/item.json`,
        ),
    );

    const resultado = new Map<number, ItemStatic>();
    for (const [rawId, item] of Object.entries(response.data)) {
      const id = Number(rawId);
      if (!Number.isFinite(id) || !item.name) continue;
      const image = item.image?.full;
      resultado.set(id, {
        id,
        name: item.name,
        iconUrl: image ? `${this.cdnBase}/cdn/${version}/img/item/${image}` : '',
      });
    }
    return resultado;
  }

  async getSpellCatalog(): Promise<Map<number, SpellStatic>> {
    if (!this.spellCatalogPromise) {
      this.spellCatalogPromise = this.loadSpellCatalog().catch((error: unknown) => {
        this.spellCatalogPromise = null;
        throw error;
      });
    }
    return this.spellCatalogPromise;
  }

  private async loadSpellCatalog(): Promise<Map<number, SpellStatic>> {
    const version = await this.getVersion();
    const response = await this.cache.getOrSet(
      `ddragon:spells:v1:${version}:${this.locale}`,
      CACHE_TTL.ddragonStaticSeconds,
      () =>
        this.fetchJson<DdragonSummonerSpellResponse>(
          `/cdn/${version}/data/${this.locale}/summoner.json`,
        ),
    );

    const resultado = new Map<number, SpellStatic>();
    for (const spell of Object.values(response.data)) {
      const id = Number(spell.id);
      if (!Number.isFinite(id) || !spell.name) continue;
      resultado.set(id, {
        id,
        name: spell.name,
        iconUrl: `${this.cdnBase}/cdn/${version}/img/spell/${spell.image.full}`,
      });
    }
    return resultado;
  }

  async getRuneCatalog(): Promise<Map<string, string>> {
    if (!this.runeCatalogPromise) {
      this.runeCatalogPromise = this.loadRuneCatalog().catch((error: unknown) => {
        this.runeCatalogPromise = null;
        throw error;
      });
    }
    return this.runeCatalogPromise;
  }

  private async loadRuneCatalog(): Promise<Map<string, string>> {
    const version = await this.getVersion();
    const response = await this.cache.getOrSet(
      `ddragon:runes:v1:${version}:${this.locale}`,
      CACHE_TTL.ddragonStaticSeconds,
      () =>
        this.fetchJson<DdragonRuneTreeRaw[]>(
          `/cdn/${version}/data/${this.locale}/runesReforged.json`,
        ),
    );

    const resultado = new Map<string, string>();
    for (const tree of response) {
      for (const slot of tree.slots ?? []) {
        for (const rune of slot.runes ?? []) {
          const normalized = normalizeLookup(rune.name);
          if (normalized && !resultado.has(normalized)) {
            resultado.set(normalized, `${this.cdnBase}/cdn/img/${rune.icon}`);
          }
        }
      }
    }
    return resultado;
  }

  /**
   * Descripción oficial de un campeón para la dirección de arte de las
   * crónicas: el `blurb` de `championFull.json` (lore oficial de Data Dragon,
   * locale configurado y, en su defecto, `en_US`) o, si no está disponible, el
   * epithet `title` del catálogo (p. ej. "the Darkin Blade"). Nunca lanza:
   * devuelve null si ninguna fuente responde (la dirección de arte continúa
   * solo con el nombre del campeón).
   */
  async getChampionOfficialDescription(championId: number): Promise<string | null> {
    // 1) Blurb oficial (championFull.json): locale configurado, luego en_US.
    for (const locale of [this.locale, 'en_US']) {
      const full = await this.getChampionFull(locale);
      const entrada = full
        ? Object.values(full.data).find((campeon) => Number(campeon.key) === championId)
        : undefined;
      const blurb = entrada?.blurb?.trim();
      if (blurb) return blurb;
    }
    // 2) Epithet oficial del catálogo (siempre disponible con champion.json).
    try {
      const catalog = await this.getChampionCatalog();
      const champion = catalog.byKey.get(championId);
      const title = champion?.title?.trim();
      if (title) return title;
    } catch (error) {
      logger.debug('Catálogo de campeones no disponible para la descripción oficial', { error });
    }
    return null;
  }

  /** Carga `championFull.json` (memoizado por locale; null si falla). */
  private getChampionFull(locale: string): Promise<DdragonChampionFullResponse | null> {
    let promise = this.championFullPorLocale.get(locale);
    if (!promise) {
      promise = this.loadChampionFull(locale).catch(() => null);
      this.championFullPorLocale.set(locale, promise);
    }
    return promise;
  }

  private async loadChampionFull(locale: string): Promise<DdragonChampionFullResponse> {
    const version = await this.getVersion();
    return this.fetchJson<DdragonChampionFullResponse>(
      `/cdn/${version}/data/${locale}/championFull.json`,
    );
  }

  getProfileIconUrl(profileIconId: number, version: string): string {
    return `${this.cdnBase}/cdn/${version}/img/profileicon/${profileIconId}.png`;
  }

  private async fetchJson<T>(path: string): Promise<T> {
    try {
      const response = await this.fetchImpl(`${this.cdnBase}${path}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Data Dragon respondió HTTP ${response.status}`);
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof DdragonError) throw error;
      throw new DdragonError(error);
    }
  }
}
