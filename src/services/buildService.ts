import {
  CACHE_TTL,
  OPGG_CLIENT_APP,
  ROLE_KEYS,
  ROLE_LABELS,
} from '../config/constants.js';
import type { LeagueRole } from '../types/app.js';
import {
  AppError,
  BuildUnavailableError,
  ChampionNotFoundError,
  LaneDetectionError,
  ProviderUnavailableError,
} from '../utils/errors.js';
import { truncate } from '../utils/format.js';
import { normalizeLookup } from '../utils/text.js';
import type { CacheService } from './cacheService.js';
import type {
  ChampionStatic,
  DdragonService,
  ItemStatic,
  SpellStatic,
} from './ddragonService.js';
import { OpggToolError, type OpggMcpClient } from './opgg/opggMcpClient.js';
import type { OpggRecord } from './opgg/opggParser.js';

const BUILD_FIELDS = [
  'champion',
  'position',
  'data.runes.{primary_page_name,primary_rune_names,secondary_page_name,secondary_rune_names,stat_mod_names,pick_rate,win,play}',
  'data.starter_items.{ids,ids_names,pick_rate,play,win}',
  'data.boots.{ids,ids_names,pick_rate,play,win}',
  'data.core_items.{ids,ids_names,pick_rate,play,win}',
  'data.fourth_items[].{ids,ids_names,pick_rate,play,win}',
  'data.fifth_items[].{ids,ids_names,pick_rate,play,win}',
  'data.last_items[].{ids,ids_names,pick_rate,play,win}',
  'data.skill_masteries.builds[].{order,pick_rate,play,win}',
  'data.skills.{order,pick_rate,play,win}',
  'data.summoner_spells.{ids,ids_names,pick_rate,play,win}',
  'data.summary.average_stats.{win_rate,pick_rate,ban_rate,play,tier,rank}',
] as const;

const LANE_FIELDS = ROLE_KEYS.map(
  (role) => `data.positions.${role}[].{champion,play,role_rate}`,
);

interface CachedBuild {
  data: OpggRecord;
  sourceUrl: string | null;
}

export interface AssetRef {
  name: string;
  iconUrl: string | null;
  count?: number;
}

export interface ItemSetView {
  items: AssetRef[];
  pickRate: number | null;
  winRate: number | null;
}

export interface RuneSummaryView {
  primaryPage: string;
  primaryRunes: AssetRef[];
  secondaryPage: string;
  secondaryRunes: AssetRef[];
  shards: string[];
  pickRate: number | null;
}

export interface SpellSummaryView {
  spells: AssetRef[];
  pickRate: number | null;
}

export interface SkillOrderView {
  priority: string[];
  order: string[];
  pickRate: number | null;
}

export interface SummaryView {
  games: number;
  winRate: number;
  pickRate: number | null;
  banRate: number | null;
  tier: number | null;
  rank: number | null;
}

export interface SituationalSlotView {
  slot: string;
  items: AssetRef[];
}

export interface BuildView {
  champion: ChampionStatic;
  position: LeagueRole;
  positionLabel: string;
  ddragonVersion: string;
  sourceUrl: string | null;
  summary: SummaryView | null;
  runes: RuneSummaryView | null;
  spells: SpellSummaryView | null;
  skills: SkillOrderView | null;
  starter: ItemSetView | null;
  core: ItemSetView | null;
  boots: ItemSetView | null;
  situational: SituationalSlotView[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((entrada): entrada is Record<string, unknown> => entrada !== null);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entrada): entrada is string => typeof entrada === 'string')
    : [];
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asOptionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asNumbers(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((entrada): entrada is number => typeof entrada === 'number' && Number.isFinite(entrada))
    : [];
}

function isLeagueRole(value: string): value is LeagueRole {
  return (ROLE_KEYS as readonly string[]).includes(value);
}

function pickRateFrom(record: Record<string, unknown> | null): number | null {
  return record ? asOptionalNumber(record.pickRate) : null;
}

/** [Q, W, E] ordenadas por puntos invertidos y por cuándo alcanzan su máximo. */
export function deriveSkillPriority(order: string[]): string[] {
  const abilities = ['Q', 'W', 'E'] as const;
  return abilities
    .map((ability) => {
      let count = 0;
      let lastIndex = -1;
      order.forEach((skill, index) => {
        if (skill === ability) {
          count += 1;
          lastIndex = index;
        }
      });
      return { ability, count, lastIndex };
    })
    .sort((left, right) => right.count - left.count || left.lastIndex - right.lastIndex)
    .map((entrada) => entrada.ability);
}

function buildItemSet(
  rawSet: unknown,
  items: Map<number, ItemStatic>,
): ItemSetView | null {
  const record = asRecord(rawSet);
  if (!record) return null;

  const ids = asNumbers(record.ids);
  const names = asStrings(record.idsNames);
  if (ids.length === 0) return null;

  const grouped = new Map<number, AssetRef>();
  ids.forEach((id, index) => {
    const existing = grouped.get(id);
    if (existing) {
      existing.count = (existing.count ?? 1) + 1;
      return;
    }
    const item = items.get(id);
    grouped.set(id, {
      name: item?.name ?? names[index] ?? `Objeto ${id}`,
      iconUrl: item?.iconUrl || null,
      count: 1,
    });
  });

  const play = asNumber(record.play);
  const win = asNumber(record.win);
  return {
    items: [...grouped.values()],
    pickRate: pickRateFrom(record),
    winRate: play > 0 ? win / play : null,
  };
}

function buildRunes(rawRunes: unknown, runeIcons: Map<string, string>): RuneSummaryView | null {
  const record = asRecord(rawRunes);
  if (!record) return null;
  const primaryNames = asStrings(record.primaryRuneNames);
  const secondaryNames = asStrings(record.secondaryRuneNames);
  const primaryPage = asString(record.primaryPageName);
  const secondaryPage = asString(record.secondaryPageName);
  if (primaryNames.length === 0 && secondaryNames.length === 0) return null;

  const toAsset = (name: string): AssetRef => ({
    name,
    iconUrl: runeIcons.get(normalizeLookup(name)) ?? null,
  });
  return {
    primaryPage,
    primaryRunes: primaryNames.map(toAsset),
    secondaryPage,
    secondaryRunes: secondaryNames.map(toAsset),
    shards: asStrings(record.statModNames),
    pickRate: pickRateFrom(record),
  };
}

function buildSpells(
  rawSpells: unknown,
  spellCatalog: Map<number, SpellStatic>,
): SpellSummaryView | null {
  const record = asRecord(rawSpells);
  if (!record) return null;
  const ids = asNumbers(record.ids);
  const names = asStrings(record.idsNames);
  if (ids.length === 0) return null;

  return {
    spells: ids.map((id, index) => {
      const spell = spellCatalog.get(id);
      return {
        name: spell?.name ?? names[index] ?? `Hechizo ${id}`,
        iconUrl: spell?.iconUrl ?? null,
      };
    }),
    pickRate: pickRateFrom(record),
  };
}

function buildSkills(rawData: Record<string, unknown>): SkillOrderView | null {
  const primary = asRecord(rawData.skills);
  const masteries = asRecord(rawData.skillMasteries);
  const fallback = asRecords(masteries?.builds)[0] ?? null;
  const source = primary && asStrings(primary.order).length > 0 ? primary : fallback;
  if (!source) return null;

  const order = asStrings(source.order)
    .map((skill) => skill.toUpperCase())
    .filter((skill) => ['Q', 'W', 'E', 'R'].includes(skill));
  if (order.length === 0) return null;

  return {
    priority: deriveSkillPriority(order),
    order,
    pickRate: pickRateFrom(source),
  };
}

function buildSituational(
  rawData: Record<string, unknown>,
  items: Map<number, ItemStatic>,
): SituationalSlotView[] {
  const slots: Array<{ key: string; slot: string }> = [
    { key: 'fourthItems', slot: '4.º objeto' },
    { key: 'fifthItems', slot: '5.º objeto' },
    { key: 'lastItems', slot: '6.º objeto' },
  ];

  const resultado: SituationalSlotView[] = [];
  for (const { key, slot } of slots) {
    const candidates = asRecords(rawData[key])
      .slice()
      .sort((left, right) => asNumber(right.pickRate) - asNumber(left.pickRate))
      .slice(0, 3);
    const seen = new Set<number>();
    const assets: AssetRef[] = [];

    for (const candidate of candidates) {
      const ids = asNumbers(candidate.ids);
      const names = asStrings(candidate.idsNames);
      ids.forEach((id, index) => {
        if (seen.has(id)) return;
        seen.add(id);
        const item = items.get(id);
        assets.push({
          name: item?.name ?? names[index] ?? `Objeto ${id}`,
          iconUrl: item?.iconUrl || null,
        });
      });
    }

    if (assets.length > 0) resultado.push({ slot, items: assets.slice(0, 5) });
  }
  return resultado;
}

/**
 * Obtiene builds actuales de OP.GG a través de su servidor MCP público y las enriquece
 * con los nombres e iconos oficiales de Data Dragon.
 */
export class BuildService {
  constructor(
    private readonly cache: CacheService,
    private readonly ddragon: DdragonService,
    private readonly opgg: OpggMcpClient,
    private readonly locale: string = 'es_ES',
  ) {}

  async getBuild(championQuery: string, requestedRole?: LeagueRole): Promise<BuildView> {
    const champion = await this.ddragon.findChampion(championQuery);
    if (!champion) {
      const suggestions = await this.ddragon.suggestChampions(championQuery).catch(() => []);
      const hint =
        suggestions.length > 0
          ? ` ¿Quisiste decir ${suggestions.map((name) => `\`${name}\``).join(', ')}?`
          : '';
      throw new ChampionNotFoundError(
        `No encontré al campeón «${truncate(championQuery, 40)}».${hint}`,
      );
    }

    const position = requestedRole ?? (await this.resolveDefaultRole(champion));
    const ddragonVersion = await this.ddragon.getVersion();
    const cacheKey = `opgg:build:v2:${this.locale}:${ddragonVersion}:${champion.id.toUpperCase()}:${position}`;

    let cached: CachedBuild;
    try {
      cached = await this.cache.getOrSet<CachedBuild>(cacheKey, CACHE_TTL.buildSeconds, async () => {
        const resultado = await this.opgg.callTool('lol_get_champion_analysis', {
          game_mode: 'ranked',
          champion: champion.id.toUpperCase(),
          position,
          lang: this.locale,
          desired_output_fields: [...BUILD_FIELDS],
          user_intent: `Mostrar la build recomendada de ${champion.name} en ${position} a un amigo en Discord`,
        });
        return { data: resultado.data, sourceUrl: resultado.sourceUrl };
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof OpggToolError) {
        throw new BuildUnavailableError(
          'OP.GG no tiene builds suficientes para ese campeón en esa línea. Prueba con otra línea.',
          { cause: error },
        );
      }
      throw new ProviderUnavailableError(undefined, { cause: error });
    }

    try {
      return await this.toView(champion, position, ddragonVersion, cached);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new ProviderUnavailableError(undefined, { cause: error });
    }
  }

  private async resolveDefaultRole(champion: ChampionStatic): Promise<LeagueRole> {
    const laneMap = await this.getLaneMap();
    const detected = laneMap.get(champion.id);
    if (!detected) {
      throw new LaneDetectionError(
        `No pude detectar la línea habitual de ${champion.name}. Indícala con el argumento \`linea\`.`,
      );
    }
    return detected;
  }

  private async getLaneMap(): Promise<Map<string, LeagueRole>> {
    const version = await this.ddragon.getVersion();
    const key = `opgg:lanes:v2:${this.locale}:${version}`;
    const raw = await this.cache.getOrSet<OpggRecord>(key, CACHE_TTL.laneMetaSeconds, async () => {
      const resultado = await this.opgg.callTool('lol_list_lane_meta_champions', {
        lang: this.locale,
        position: 'all',
        desired_output_fields: LANE_FIELDS,
        user_intent: 'Elegir la línea habitual de un campeón para una build',
      });
      return resultado.data;
    });

    const catalog = await this.ddragon.getChampionCatalog();
    const data = asRecord(raw.data);
    const positions = asRecord(data?.positions);
    const best = new Map<string, { role: LeagueRole; play: number }>();

    if (!positions) {
      throw new ProviderUnavailableError(undefined, {
        cause: new Error('OP.GG devolvió la lista de líneas sin el campo positions.'),
      });
    }

    for (const role of ROLE_KEYS) {
      for (const entrada of asRecords(positions[role])) {
        const rawChampion = asString(entrada.champion);
        const champion = catalog.byAlias.get(normalizeLookup(rawChampion));
        if (!champion) continue;
        const play = asNumber(entrada.play);
        const previous = best.get(champion.id);
        if (!previous || play > previous.play) best.set(champion.id, { role, play });
      }
    }

    if (best.size === 0) {
      throw new ProviderUnavailableError(undefined, {
        cause: new Error('OP.GG devolvió la lista de líneas vacía o con campeones desconocidos.'),
      });
    }
    return new Map([...best.entries()].map(([championId, entrada]) => [championId, entrada.role]));
  }

  private async toView(
    champion: ChampionStatic,
    position: LeagueRole,
    ddragonVersion: string,
    cached: CachedBuild,
  ): Promise<BuildView> {
    const data = asRecord(cached.data.data);
    if (!data) {
      throw new BuildUnavailableError(
        `OP.GG no tiene builds suficientes para ${champion.name} en ${ROLE_LABELS[position]}. Prueba con otra línea.`,
      );
    }

    const [items, spellCatalog, runeIcons] = await Promise.all([
      this.ddragon.getItemCatalog(),
      this.ddragon.getSpellCatalog(),
      this.ddragon.getRuneCatalog(),
    ]);

    const summaryRecord = asRecord(asRecord(data.summary)?.averageStats);
    const summary: SummaryView | null = summaryRecord
      ? {
          games: asNumber(summaryRecord.play),
          winRate: asNumber(summaryRecord.winRate),
          pickRate: asOptionalNumber(summaryRecord.pickRate),
          banRate: asOptionalNumber(summaryRecord.banRate),
          tier: asOptionalNumber(summaryRecord.tier),
          rank: asOptionalNumber(summaryRecord.rank),
        }
      : null;

    const starter = buildItemSet(data.starterItems, items);
    const core = buildItemSet(data.coreItems, items);
    const boots = buildItemSet(data.boots, items);
    const runes = buildRunes(data.runes, runeIcons);
    const spells = buildSpells(data.summonerSpells, spellCatalog);
    const skills = buildSkills(data);
    const situational = buildSituational(data, items);

    if (!starter && !core && !runes && !spells && !skills) {
      throw new BuildUnavailableError(
        `OP.GG no tiene builds suficientes para ${champion.name} en ${ROLE_LABELS[position]}. Prueba con otra línea.`,
      );
    }

    return {
      champion,
      position,
      positionLabel: ROLE_LABELS[position],
      ddragonVersion,
      sourceUrl: cached.sourceUrl,
      summary,
      runes,
      spells,
      skills,
      starter,
      core,
      boots,
      situational,
    };
  }
}
