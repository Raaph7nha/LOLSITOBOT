import type { ClashRosterRole, LeagueRole, RankedQueueKey } from '../types/app.js';
import type { RankedQueueType } from '../types/riot.js';

export const QUEUE_IDS = {
  RANKED_SOLO: 420,
  RANKED_FLEX: 440,
} as const;

export const RANKED_QUEUES = [
  { key: 'solo', type: 'RANKED_SOLO_5x5', label: 'Solo/Dúo' },
  { key: 'flex', type: 'RANKED_FLEX_SR', label: 'Flex 5v5' },
] as const satisfies ReadonlyArray<{
  key: RankedQueueKey;
  type: RankedQueueType;
  label: string;
}>;

export const ROLE_KEYS: readonly LeagueRole[] = ['top', 'jungle', 'mid', 'adc', 'support'];

/**
 * Las 5 líneas del roster de Clash del portal web (`clash_rosters.slots`).
 * Claves JSONB en MAYÚSCULAS, fijas y ordenadas TOP → UTILITY.
 */
export const CLASH_ROLES: readonly ClashRosterRole[] = [
  'TOP',
  'JUNGLE',
  'MIDDLE',
  'BOTTOM',
  'UTILITY',
];

export const ROLE_LABELS: Record<LeagueRole, string> = {
  top: 'Top',
  jungle: 'Jungla',
  mid: 'Mid',
  adc: 'ADC',
  support: 'Soporte',
};

export const QUEUE_LABELS: Record<number, string> = {
  400: 'Normal (draft)',
  420: 'Solo/Dúo',
  430: 'Normal (ciegas)',
  440: 'Flex 5v5',
  450: 'ARAM',
  490: 'Quickplay',
  700: 'Clash',
  720: 'ARAM: al azar',
  900: 'URF',
  1700: 'Arena',
  1710: 'Arena',
};

export const RANKED_QUEUE_IDS: readonly number[] = [QUEUE_IDS.RANKED_SOLO, QUEUE_IDS.RANKED_FLEX];

export const TIER_ORDER: readonly string[] = [
  'IRON',
  'BRONZE',
  'SILVER',
  'GOLD',
  'PLATINUM',
  'EMERALD',
  'DIAMOND',
  'MASTER',
  'GRANDMASTER',
  'CHALLENGER',
];

export const APEX_TIERS: readonly string[] = ['MASTER', 'GRANDMASTER', 'CHALLENGER'];

export const DIVISIONS: readonly string[] = ['I', 'II', 'III', 'IV'];

export const TIER_LABELS_ES: Record<string, string> = {
  IRON: 'Hierro',
  BRONZE: 'Bronce',
  SILVER: 'Plata',
  GOLD: 'Oro',
  PLATINUM: 'Platino',
  EMERALD: 'Esmeralda',
  DIAMOND: 'Diamante',
  MASTER: 'Maestro',
  GRANDMASTER: 'Gran Maestro',
  CHALLENGER: 'Retador',
};

export const COLORS = {
  brand: 0x5865f2,
  win: 0x2ecc71,
  loss: 0xe74c3c,
  tilt: 0xe67e22,
  gold: 0xf1c40f,
  info: 0x3498db,
  neutral: 0x95a5a6,
  purple: 0x9b59b6,
} as const;

/** Las partidas clasificatorias de menos de 5 minutos se tratan como remake. */
export const MIN_RANKED_GAME_SECONDS = 300;

export const CACHE_TTL = {
  accountSeconds: 24 * 60 * 60,
  summonerSeconds: 5 * 60,
  leagueSeconds: 2 * 60,
  masterySeconds: 10 * 60,
  matchIdsSeconds: 30,
  matchDetailsSeconds: 30 * 24 * 60 * 60,
  ddragonVersionsSeconds: 60 * 60,
  ddragonStaticSeconds: 24 * 60 * 60,
  buildSeconds: 6 * 60 * 60,
  laneMetaSeconds: 12 * 60 * 60,
} as const;

export const OPGG_CLIENT_APP = 'lol-friends-bot/1.0.0';

/**
 * Canal público por defecto para TODOS los anuncios de eventos y Clash
 * (#clash-torneos). Override opcional SOLO por env `EVENTS_CHANNEL_ID`
 * (resuelto en `AppConfig.eventsChannelId`). Los recordatorios (24 h / 1 h
 * antes y al inicio) salen por el `channel_id` guardado en Neon, que al
 * crear el anuncio es este mismo canal.
 */
export const DEFAULT_EVENTS_CHANNEL_ID = '1557904479213461615';

/**
 * Canal fijo #chat-ligoleyen: chat normal del servidor. Los comentarios
 * sarcásticos/de humor generado por IA ya NO se publican aquí (se redirigen al
 * canal de reportes `REPORTES_LOLSITO_CHANNEL_ID`). NUNCA debe modificarse.
 *
 * Sigue siendo el destino de los anuncios de stack, `/buscar-equipo` y del
 * botón "PUBLICAR RANKING EN DISCORD" del portal web (decisión explícita: el
 * ranking NO se mueve al canal de reportes).
 */
export const CHAT_LIGOLEYEN_CHANNEL_ID = '1557880018032402503';

/**
 * Canal de ANUNCIOS de noticias de League of Legends (`1557863305224388648`):
 * destino por defecto del worker de noticias (`lolNewsWorker`), registrado en
 * `bot_channels` con feature_key `lol_news` al arrancar (ON CONFLICT DO
 * NOTHING: nunca pisa un cambio del admin). Las publicaciones van SIEMPRE con
 * `allowedMentions: { parse: [] }` (sin @everyone/@here ni pings). No se
 * confunde con el canal de reportes (`CANAL_ALERTAS_REPORTES_ID`) ni con el
 * chat general (`CHAT_LIGOLEYEN_CHANNEL_ID`).
 */
export const LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID = '1557863305224388648';

/**
 * Canal de reportes OBSOLETO (`#reportes-lolsito` antiguo): ya NO se usa como
 * destino de NINGUNA publicación. Se conserva SOLO como valor de saneamiento:
 * al arrancar, `bot_channels` y `scheduled_jobs` migran cualquier referencia
 * residual (y las filas de alertas/reportes que quedaron en el chat general
 * por la migración intermedia) hacia `CANAL_ALERTAS_REPORTES_ID` — ver
 * `BotDatabase.saneamientoCanalesReportes`.
 */
export const CANAL_REPORTES_OBSOLETO_ID = '1557880079407906909';

/**
 * Canal VIGENTE de alertas y reportes de LOLSITO (`1583450880940965999`):
 * destino por defecto de los reportes de partidas (Match-V5 y VALORANT), las
 * alertas de rango (rachs, tilt, ascensos/descensos, caídas de LP), los
 * reportes semanales y los comentarios automáticos de IA ("spam automático"
 * de roastService). Reemplaza al canal roto `1557880079407906909`
 * (`CANAL_REPORTES_OBSOLETO_ID`) y al paso intermedio por el chat general
 * (`1557880018032402503`). Overrides por env: `MATCH_REPORTS_CHANNEL_ID`,
 * `RANK_ALERTS_CHANNEL_ID`, `WEEKLY_REPORT_CHANNEL_ID`.
 */
export const CANAL_ALERTAS_REPORTES_ID = '1583450880940965999';

/**
 * Canal de reportes LOLSITO: destino de TODAS las publicaciones de comentarios
 * sarcásticos/de humor generado por IA (ciclo automático de roastService con
 * cooldown de 1 h y slash command `/comentario`) y fallback del digest. Alias
 * de `CANAL_ALERTAS_REPORTES_ID` (`1583450880940965999`).
 */
export const REPORTES_LOLSITO_CHANNEL_ID = CANAL_ALERTAS_REPORTES_ID;

/** Cooldown estricto por persona de los roast: 1 hora (tabla `ai_roast_logs`). */
export const ROAST_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * IDs fijos de canales/categoría del servidor LoL. NUNCA deben modificarse;
 * se siembran en la tabla `bot_channels` al arrancar
 * (feature_key: rank_alerts / match_reports / events_hub / voice_category).
 * La siembra usa `ON CONFLICT DO NOTHING`: NUNCA pisa overrides existentes
 * (los obsoletos se corrigen con el saneamiento de arranque).
 *
 * `rankAlerts` y `matchReports` apuntan al canal vigente de alertas/reportes
 * `CANAL_ALERTAS_REPORTES_ID` (`1583450880940965999`).
 */
export const FIXED_LOL_CHANNEL_IDS = {
  rankAlerts: CANAL_ALERTAS_REPORTES_ID,
  matchReports: CANAL_ALERTAS_REPORTES_ID,
  eventsHub: DEFAULT_EVENTS_CHANNEL_ID,
  voiceCategory: '1557879624677990411',
} as const;

/**
 * Capacidad ilimitada de las salas privadas de stack: `stack_rooms.max_slots = 0`
 * actúa como centinela, coherente con `userLimit = 0` de Discord (sin límite).
 */
export const UNLIMITED_MAX_SLOTS = 0;

/** ¿Capacidad ilimitada? (centinela `max_slots = 0`). */
export function isUnlimitedSlots(maxSlots: number): boolean {
  return maxSlots <= UNLIMITED_MAX_SLOTS;
}

/** Capacidad legible en UI: `∞` si es ilimitada; si no, el número. */
export function formatCapacity(maxSlots: number): string {
  return isUnlimitedSlots(maxSlots) ? '∞' : String(maxSlots);
}

/** `openSlots` de un stack ilimitado: siempre "hay cupo" (para `/stacks`). */
export const UNLIMITED_OPEN_SLOTS = 999;

// ── Constantes de VALORANT ────────────────────────────────────────────────────

/**
 * Canal por defecto para reportes de partidas de Valorant: FALLBACK de
 * emergencia (canal de alertas/reportes vigente) mientras no se corra
 * `/setup valorant`, que registra el canal `valorant_reports` de la
 * subcomunidad abierta `🎯 · VALORANT` en `bot_channels`. Las publicaciones
 * van SIEMPRE con `allowedMentions: { parse: [] }` (sin @everyone/@here ni
 * pings).
 */
export const DEFAULT_VALORANT_REPORTS_CHANNEL_ID = CANAL_ALERTAS_REPORTES_ID;

/** Cooldown de roast de Valorant: 1 hora (tabla `ai_roast_logs`). */
export const VALORANT_ROAST_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * Colores para embeds de Valorant. `brand` es el azul neón en 24 bits
 * (0x309EFF); los colores de embed de Discord deben caber en 0xFFFFFF.
 * `win`/`loss`/`draw` son el color lateral dinámico del embed de reporte
 * (verde victoria, rojo derrota y ámbar empate).
 */
export const VALORANT_COLORS = {
  brand: 0x309eff, // Color principal de Valorant (azul neón)
  win: 0x2ecc71, // Verde esmeralda (victoria)
  loss: 0xe74c3c, // Rojo (derrota)
  draw: 0xf39c12, // Ámbar (empate)
  rank: 0x4a9fff,
} as const;
