import dotenv from 'dotenv';
import { z } from 'zod';
import { CANAL_ALERTAS_REPORTES_ID, DEFAULT_EVENTS_CHANNEL_ID } from './constants.js';
import type { LogLevel } from '../utils/logger.js';

dotenv.config({ quiet: true });

export const RIOT_PLATFORMS = [
  'br1',
  'eun1',
  'euw1',
  'jp1',
  'kr',
  'la1',
  'la2',
  'na1',
  'oc1',
  'ph2',
  'sg2',
  'th2',
  'tr1',
  'tw2',
  'vn2',
] as const;

export const RIOT_REGIONS = ['americas', 'asia', 'europe', 'sea'] as const;

export type RiotPlatform = (typeof RIOT_PLATFORMS)[number];
export type RiotRegion = (typeof RIOT_REGIONS)[number];

const snowflake = z
  .string()
  .trim()
  .regex(/^\d{17,20}$/, 'debe ser un ID numérico de Discord (snowflake)');

const envSchema = z.object({
  DISCORD_TOKEN: z.string().trim().min(1, 'falta el token del bot'),
  DISCORD_CLIENT_ID: snowflake,
  /** Secret del application de Discord: firma los tokens de sesión del portal web. */
  DISCORD_CLIENT_SECRET: z.string().trim().min(1).optional(),
  DISCORD_GUILD_ID: snowflake,
  DISCORD_CHANNEL_ID: snowflake,
  /**
   * IDs de Discord (snowflakes, separados por comas) autorizados a usar el
   * panel de administración `/admin` del portal web y la API protegida
   * `/api/admin/*`. Vacío/ausente = panel de administración desactivado
   * (todas las rutas admin responden 503).
   */
  DISCORD_ADMIN_IDS: z.string().trim().optional(),
  /**
   * Token de administración alternativo (para integraciones/service accounts):
   * se envía en el header `X-Admin-Token`. Si se define, una petición con ese
   * token exacto se acepta como admin sin sesión de Discord. Opcional.
   */
  ADMIN_API_TOKEN: z.string().trim().min(8).optional(),
  VERIFIED_ROLE_ID: snowflake.optional(),
  WELCOME_CHANNEL_ID: snowflake.optional(),
  INFO_CHANNEL_ID: snowflake.optional(),
  RANK_ALERTS_CHANNEL_ID: snowflake.optional(),
  MATCH_REPORTS_CHANNEL_ID: snowflake.optional(),
  EVENTS_CHANNEL_ID: snowflake.optional(),
  WEEKLY_REPORT_CHANNEL_ID: snowflake.optional(),
  VOICE_CREATOR_CHANNEL_ID: snowflake.optional(),
  CHAT_CHANNEL_ID: snowflake.optional(),
  /**
   * Canal de FORO (GuildForum) en modo galería donde el bot publica las
   * tarjetas visuales de LOLSITO (Carry MVP, Racha de derrotas, /comentario y
   * Clash 5/5) como hilos con portada. Opcional: vacío/ausente = galería
   * desactivada (los canales fijos siguen publicando como siempre).
   */
  FORUM_GALLERY_CHANNEL_ID: snowflake.optional(),
  /**
   * Anti-spam de las alertas automáticas de LOLSITO (todas opcionales, con
   * defaults seguros; vacías = valor por defecto):
   * - `ALERT_COOLDOWN_HOURS`: cooldown por `(discord_id, trigger_type)`.
   * - `ALERT_DAILY_QUOTA`: cupo de alertas públicas por usuario cada 24 h
   *   (los eventos mayores —Carry MVP— lo omiten).
   * - `ALERT_CHANNEL_LIMIT` / `ALERT_CHANNEL_WINDOW_MINUTES`: límite global
   *   de mensajes del canal de reportes en una ventana deslizante.
   * - `ALERT_ACTIVITY_WINDOW_HOURS`: ventana anti-spotlight (si solo 1
   *   usuario vinculado tuvo actividad en ella, las alertas menores van a
   *   digest).
   * - `ALERT_NIGHT_START_HOUR` / `ALERT_NIGHT_END_HOUR`: franja nocturna
   *   America/Bogota en la que las alertas menores se acumulan en digest.
   */
  ALERT_COOLDOWN_HOURS: z.coerce.number().int().min(1).max(168).default(8),
  ALERT_DAILY_QUOTA: z.coerce.number().int().min(0).max(100).default(2),
  ALERT_CHANNEL_LIMIT: z.coerce.number().int().min(1).max(50).default(2),
  ALERT_CHANNEL_WINDOW_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
  ALERT_ACTIVITY_WINDOW_HOURS: z.coerce.number().int().min(1).max(24).default(3),
  ALERT_NIGHT_START_HOUR: z.coerce.number().int().min(0).max(23).default(0),
  ALERT_NIGHT_END_HOUR: z.coerce.number().int().min(0).max(24).default(7),
  RIOT_API_KEY: z.string().trim().min(1, 'falta la API Key de Riot'),
  RIOT_PLATFORM: z.enum(RIOT_PLATFORMS).default('la1'),
  RIOT_REGION: z.enum(RIOT_REGIONS).default('americas'),
  /**
   * API key de HenrikDev (fuente oficial de los datos de VALORANT: cuentas,
   * partidas v3 y MMR en región `latam`). Opcional: si falta, el poller de
   * VALORANT se desactiva en silencio sin afectar LoL (la vinculación y las
   * crónicas siguen usando la capa gratuita sin key).
   */
  HENRIK_API_KEY: z.string().trim().min(1).optional(),
  /**
   * Worker de roles automáticos de VALORANT (rango + agente más jugado):
   * - `VALORANT_ROLE_SYNC_INTERVAL_MS`: intervalo entre ciclos de lote
   *   (default 25 min; ventana pedida 20–30 min).
   * - `VALORANT_ROLE_SYNC_EXPIRY_HOURS`: vigencia de la sincronización por
   *   cuenta antes de volver a consultarla (default 6 h; el worker solo toma
   *   cuentas sin sincronizar o vencidas — anti-saturación).
   */
  VALORANT_ROLE_SYNC_INTERVAL_MS: z.coerce.number().int().min(300_000).max(86_400_000).default(1_500_000),
  VALORANT_ROLE_SYNC_EXPIRY_HOURS: z.coerce.number().int().min(1).max(168).default(6),
  DATABASE_URL: z.string().trim().min(1, 'falta DATABASE_URL (cadena de conexión de PostgreSQL)'),
  POLL_INTERVAL_MS: z.coerce.number().int().min(30_000).max(86_400_000).default(180_000),
  MATCH_HISTORY_COUNT: z.coerce.number().int().min(1).max(100).default(10),
  RIOT_MIN_REQUEST_INTERVAL_MS: z.coerce.number().int().min(0).max(5_000).default(60),
  RIOT_MAX_RETRIES: z.coerce.number().int().min(0).max(8).default(4),
  LOL_LOCALE: z
    .string()
    .trim()
    .regex(/^[a-z]{2,3}_[A-Z]{2}$/, 'usa un locale como es_ES o en_US')
    .default('es_ES'),
  OPGG_MCP_URL: z.string().trim().url('debe ser una URL válida').default('https://mcp-api.op.gg/mcp'),
  /** URI de callback OAuth2 registrada en el application de Discord. */
  DISCORD_REDIRECT_URI: z.string().trim().url('debe ser una URL válida').optional(),
  /** Origin del frontend del portal web (CORS + redirección post-login). */
  WEB_ORIGIN: z.string().trim().url('debe ser una URL válida').default('http://localhost:5173'),
  GEMINI_API_KEY: z.string().trim().min(1).optional(),
  GEMINI_TEXT_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_IMAGE_MODEL: z.string().trim().min(1).default('gemini-2.5-flash-image'),
  /**
   * Cloudflare Workers AI (generación de imágenes de crónicas/roasts):
   * cuenta + token obligatorios para activarla; `CLOUDFLARE_IMAGE_MODEL` es
   * el override del modelo de imagen (default del pipeline
   * `@cf/black-forest-labs/flux-2-dev`; valor recomendado para Render
   * `@cf/black-forest-labs/flux-1-schnell` o el activo en tu cuenta). Sin
   * cuenta/token el pipeline cae limpiamente al splash de Data Dragon.
   */
  CLOUDFLARE_ACCOUNT_ID: z.string().trim().min(1).optional(),
  CLOUDFLARE_API_TOKEN: z.string().trim().min(1).optional(),
  CLOUDFLARE_IMAGE_MODEL: z.string().trim().min(1).optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  /** Secret OAuth2 de Discord; null = login web desactivado limpiamente. */
  discordClientSecret: string | null;
  discordGuildId: string;
  discordChannelId: string;
  /** IDs de Discord autorizados en el panel de administración (`DISCORD_ADMIN_IDS`). */
  adminIds: string[];
  /** Token de administración por header (`ADMIN_API_TOKEN`); null = desactivado. */
  adminApiToken: string | null;
  verifiedRoleId: string | null;
  welcomeChannelId: string;
  /** Canal de información de la guía del servidor; override opcional por env. */
  infoChannelId: string;
  /**
   * Canal de alertas de rango (rachs, tilt, ascensos/descensos, caídas de LP).
   * Default: canal vigente de alertas/reportes `CANAL_ALERTAS_REPORTES_ID`
   * (`1583450880940965999`); los canales obsoleto `1557880079407906909` e
   * intermedio `1557880018032402503` ya NO se usan como fallback.
   */
  rankAlertsChannelId: string;
  /**
   * Canal de reportes post-partida (Match-V5). Default:
   * `CANAL_ALERTAS_REPORTES_ID` (`1583450880940965999`); override opcional
   * `MATCH_REPORTS_CHANNEL_ID`.
   */
  matchReportsChannelId: string;
  /**
   * Canal público por defecto para TODOS los anuncios de eventos y Clash
   * y sus recordatorios (#clash-torneos); override SOLO por
   * `EVENTS_CHANNEL_ID` (default `DEFAULT_EVENTS_CHANNEL_ID`).
   */
  eventsChannelId: string;
  /**
   * Canal fijo de reportes semanales. Default: chat general
   * `CANAL_ALERTAS_REPORTES_ID` (`1583450880940965999`); los canales
   * obsoleto `1557880079407906909` e intermedio `1557880018032402503` ya NO
   * se usan como fallback.
   */
  weeklyReportChannelId: string;
  /** Canal disparador fijo de creación de salas; override opcional por env. */
  voiceCreatorChannelId: string;
  /** Canal #chat-ligoleyen (anuncios de stacks); null = búsqueda por nombre. */
  chatChannelId: string | null;
  /**
   * Canal de foro de Discord (modo galería) para las tarjetas visuales de
   * LOLSITO; null = galería desactivada (publicación solo en canales fijos).
   */
  forumGalleryChannelId: string | null;
  /** Cooldown por `(discord_id, trigger_type)` en horas (default 8). */
  alertCooldownHours: number;
  /** Cupo de alertas públicas por usuario cada 24 h (default 2; majors omiten). */
  alertDailyQuota: number;
  /** Máximo de mensajes de alerta por ventana del canal de reportes. */
  alertChannelLimit: number;
  /** Ventana deslizante del límite global del canal, en minutos. */
  alertChannelWindowMinutes: number;
  /** Ventana anti-spotlight en horas (1 usuario activo ⇒ digest). */
  alertActivityWindowHours: number;
  /** Hora de inicio de la franja nocturna America/Bogota (inclusive, 0–23). */
  alertNightStartHour: number;
  /** Hora de fin de la franja nocturna America/Bogota (exclusive, 0–24). */
  alertNightEndHour: number;
  riotApiKey: string;
  riotPlatform: RiotPlatform;
  riotRegion: RiotRegion;
  /** API key de HenrikDev (VALORANT); null = poller de VALORANT desactivado. */
  henrikApiKey: string | null;
  /** Intervalo entre ciclos del worker de roles de VALORANT (ms). */
  valorantRoleSyncIntervalMs: number;
  /** Vigencia de la sincronización de roles de VALORANT por cuenta (horas). */
  valorantRoleSyncExpiryHours: number;
  databaseUrl: string;
  pollIntervalMs: number;
  matchHistoryCount: number;
  riotMinRequestIntervalMs: number;
  riotMaxRetries: number;
  lolLocale: string;
  opggMcpUrl: string;
  /** Callback OAuth2 explícito; null = se deriva de RENDER_EXTERNAL_URL/localhost. */
  discordRedirectUri: string | null;
  /** Origin del frontend web (default `http://localhost:5173`). */
  webOrigin: string;
  /** API key de Google AI Studio; null = IA desactivada silenciosamente. */
  geminiApiKey: string | null;
  /**
   * Modelo de texto para copy corto de anuncios y comentarios sarcásticos del
   * canal de reportes (GEMINI_TEXT_MODEL, default `gemini-3.5-flash-lite`).
   */
  geminiTextModel: string;
  /** Modelo de imagen para banners de eventos (GEMINI_IMAGE_MODEL). */
  geminiImageModel: string;
  /** Cuenta de Cloudflare Workers AI; null = imágenes solo vía Data Dragon. */
  cloudflareAccountId: string | null;
  /** Token de API de Cloudflare Workers AI. */
  cloudflareApiToken: string | null;
  /** Modelo de imagen de Workers AI; null = default del pipeline. */
  cloudflareImageModel: string | null;
  logLevel: LogLevel;
}

/**
 * `DISCORD_ADMIN_IDS` (IDs separados por comas/espacios) → lista limpia de
 * snowflakes. Valores vacíos o no numéricos se descartan en silencio.
 */
export function parsearAdminIds(valor: string | undefined): string[] {
  if (!valor) return [];
  return valor
    .split(/[,;\s]+/)
    .map((id) => id.trim())
    .filter((id) => /^\d{17,20}$/.test(id));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Variables opcionales vacías (comunes en archivos .env) se tratan como no definidas.
  const normalized: NodeJS.ProcessEnv = { ...env };
  for (const key of [
    'VERIFIED_ROLE_ID',
    'WELCOME_CHANNEL_ID',
    'INFO_CHANNEL_ID',
    'RANK_ALERTS_CHANNEL_ID',
    'MATCH_REPORTS_CHANNEL_ID',
    'EVENTS_CHANNEL_ID',
    'WEEKLY_REPORT_CHANNEL_ID',
    'VOICE_CREATOR_CHANNEL_ID',
    'CHAT_CHANNEL_ID',
    'FORUM_GALLERY_CHANNEL_ID',
    'ALERT_COOLDOWN_HOURS',
    'ALERT_DAILY_QUOTA',
    'ALERT_CHANNEL_LIMIT',
    'ALERT_CHANNEL_WINDOW_MINUTES',
    'ALERT_ACTIVITY_WINDOW_HOURS',
    'ALERT_NIGHT_START_HOUR',
    'ALERT_NIGHT_END_HOUR',
    'DISCORD_CLIENT_SECRET',
    'DISCORD_REDIRECT_URI',
    'DISCORD_ADMIN_IDS',
    'ADMIN_API_TOKEN',
    'HENRIK_API_KEY',
    'GEMINI_API_KEY',
    'GEMINI_TEXT_MODEL',
    'GEMINI_IMAGE_MODEL',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_IMAGE_MODEL',
  ] as const) {
    const valor = normalized[key];
    if (valor !== undefined && valor.trim().length === 0) {
      delete normalized[key];
    }
  }

  // Sanitización explícita de URLs: WEB_ORIGIN y DISCORD_REDIRECT_URI se
  // recortan ANTES de validarlas como URL (espacios accidentales al copiar
  // valores en .env son comunes); si quedan vacías se tratan como no
  // definidas (default de WEB_ORIGIN y derivación del redirect desde
  // RENDER_EXTERNAL_URL).
  for (const key of ['WEB_ORIGIN', 'DISCORD_REDIRECT_URI'] as const) {
    const valor = normalized[key];
    if (typeof valor !== 'string') continue;
    const trimmed = valor.trim();
    if (trimmed) {
      normalized[key] = trimmed;
    } else {
      delete normalized[key];
    }
  }

  const parsed = envSchema.safeParse(normalized);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(env)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Configuración inválida. Revisa tu archivo .env → ${details}`);
  }

  const valor = parsed.data;
  return {
    discordToken: valor.DISCORD_TOKEN,
    discordClientId: valor.DISCORD_CLIENT_ID,
    discordClientSecret: valor.DISCORD_CLIENT_SECRET ?? null,
    discordGuildId: valor.DISCORD_GUILD_ID,
    discordChannelId: valor.DISCORD_CHANNEL_ID,
    adminIds: parsearAdminIds(valor.DISCORD_ADMIN_IDS),
    adminApiToken: valor.ADMIN_API_TOKEN ?? null,
    verifiedRoleId: valor.VERIFIED_ROLE_ID ?? null,
    welcomeChannelId: valor.WELCOME_CHANNEL_ID ?? valor.DISCORD_CHANNEL_ID,
    infoChannelId: valor.INFO_CHANNEL_ID ?? '1557863302510411829',
    rankAlertsChannelId: valor.RANK_ALERTS_CHANNEL_ID ?? CANAL_ALERTAS_REPORTES_ID,
    matchReportsChannelId: valor.MATCH_REPORTS_CHANNEL_ID ?? CANAL_ALERTAS_REPORTES_ID,
    eventsChannelId: valor.EVENTS_CHANNEL_ID ?? DEFAULT_EVENTS_CHANNEL_ID,
    weeklyReportChannelId: valor.WEEKLY_REPORT_CHANNEL_ID ?? CANAL_ALERTAS_REPORTES_ID,
    voiceCreatorChannelId: valor.VOICE_CREATOR_CHANNEL_ID ?? '1557891661445603428',
    chatChannelId: valor.CHAT_CHANNEL_ID ?? null,
    forumGalleryChannelId: valor.FORUM_GALLERY_CHANNEL_ID ?? null,
    alertCooldownHours: valor.ALERT_COOLDOWN_HOURS,
    alertDailyQuota: valor.ALERT_DAILY_QUOTA,
    alertChannelLimit: valor.ALERT_CHANNEL_LIMIT,
    alertChannelWindowMinutes: valor.ALERT_CHANNEL_WINDOW_MINUTES,
    alertActivityWindowHours: valor.ALERT_ACTIVITY_WINDOW_HOURS,
    alertNightStartHour: valor.ALERT_NIGHT_START_HOUR,
    alertNightEndHour: valor.ALERT_NIGHT_END_HOUR,
    riotApiKey: valor.RIOT_API_KEY,
    riotPlatform: valor.RIOT_PLATFORM,
    riotRegion: valor.RIOT_REGION,
    henrikApiKey: valor.HENRIK_API_KEY ?? null,
    valorantRoleSyncIntervalMs: valor.VALORANT_ROLE_SYNC_INTERVAL_MS,
    valorantRoleSyncExpiryHours: valor.VALORANT_ROLE_SYNC_EXPIRY_HOURS,
    databaseUrl: valor.DATABASE_URL,
    pollIntervalMs: valor.POLL_INTERVAL_MS,
    matchHistoryCount: valor.MATCH_HISTORY_COUNT,
    riotMinRequestIntervalMs: valor.RIOT_MIN_REQUEST_INTERVAL_MS,
    riotMaxRetries: valor.RIOT_MAX_RETRIES,
    lolLocale: valor.LOL_LOCALE,
    opggMcpUrl: valor.OPGG_MCP_URL,
    discordRedirectUri: valor.DISCORD_REDIRECT_URI ?? null,
    webOrigin: valor.WEB_ORIGIN,
    geminiApiKey: valor.GEMINI_API_KEY ?? null,
    geminiTextModel: valor.GEMINI_TEXT_MODEL,
    geminiImageModel: valor.GEMINI_IMAGE_MODEL,
    cloudflareAccountId: valor.CLOUDFLARE_ACCOUNT_ID ?? null,
    cloudflareApiToken: valor.CLOUDFLARE_API_TOKEN ?? null,
    cloudflareImageModel: valor.CLOUDFLARE_IMAGE_MODEL ?? null,
    logLevel: valor.LOG_LEVEL,
  };
}
