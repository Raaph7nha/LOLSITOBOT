import { Pool, types } from 'pg';
import {
  CLASH_ROLES,
  FIXED_LOL_CHANNEL_IDS,
  LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID,
  ROAST_COOLDOWN_MS,
} from '../config/constants.js';
import type {
  AdminDiscordMessage,
  BotChannelConfig,
  ClashEvent,
  ClashEventStatus,
  ClashSignup,
  ClashSignupRole,
  ClashRoster,
  ClashRosterRole,
  ClashRosterSlots,
  ClashSlot,
  CustomEvent,
  CustomEventRsvp,
  DefaultScheduledJob,
  DiscordWelcomeConfig,
  LolNewsAnnouncement,
  LolNewsState,
  GameVoiceRoom,
  LinkedAccount,
  LinkedUser,
  LiveScoutAlert,
  MatchReportRow,
  MatchReportStatus,
  PartyLobby,
  PartySlotKey,
  ScheduledJob,
  ScheduledJobSchedule,
  ScheduledJobType,
  ServerInfoState,
  StackRoom,
  TempVoiceChannel,
  ValorantMatchReportStatus,
} from '../types/app.js';
import type { PendingDigestEvent, UserAlertMode } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { logger } from '../utils/logger.js';

// node-postgres devuelve INT8 (BIGINT) como string para no perder precisión.
// Nuestras columnas BIGINT son marcas de tiempo Unix (ms), seguras como number.
types.setTypeParser(types.builtins.INT8, (valor: string) => Number(valor));

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS linked_users (
  discord_id TEXT PRIMARY KEY,
  puuid TEXT NOT NULL UNIQUE,
  game_name TEXT NOT NULL,
  tag_line TEXT NOT NULL,
  history_initialized INTEGER NOT NULL DEFAULT 0,
  linked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rank_state (
  -- SIN clave foránea a linked_users(puuid): el PUID de una cuenta
  -- SECUNDARIA vive en linked_users.lol_secondary_puuid, no en
  -- linked_users.puuid, y la FK rechazaba el guardado de rangos de
  -- secundarias (rank_state_puuid_fkey, error 23503). La limpieza en
  -- cascada que aportaba la FK se hace ahora de forma explícita
  -- (borrarRankStatesDePuids en unlinkAccount/replaceLinkedAccount).
  puuid TEXT NOT NULL,
  queue_type TEXT NOT NULL,
  tier TEXT,
  division TEXT,
  league_points INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (puuid, queue_type)
);

CREATE TABLE IF NOT EXISTS match_reports (
  match_id TEXT NOT NULL,
  puuid TEXT NOT NULL,
  discord_id TEXT NOT NULL,
  queue_id INTEGER,
  champion_id INTEGER,
  win INTEGER,
  played_at BIGINT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'ignored', 'baseline')),
  payload_json TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (match_id, puuid)
);

CREATE INDEX IF NOT EXISTS idx_match_reports_pending
  ON match_reports (puuid, status, played_at);

CREATE TABLE IF NOT EXISTS api_cache (
  cache_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_cache_expires ON api_cache (expires_at);

-- Scheduler persistente: sobrevive a reinicios de Render (last_run_at deduplica).
CREATE TABLE IF NOT EXISTS scheduled_jobs (
  job_key TEXT PRIMARY KEY,
  job_type TEXT NOT NULL CHECK (job_type IN ('clash', 'skins', 'weekly_report')),
  name TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('weekly', 'interval')),
  day_of_week INTEGER,
  hour INTEGER NOT NULL DEFAULT 0,
  minute INTEGER NOT NULL DEFAULT 0,
  interval_minutes INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  updated_at TEXT NOT NULL
);

-- Tabla histórica de ofertas de skins: el comando /ofertas-skins y su job se
-- eliminaron (refactor /eventos); la tabla se mantiene por compatibilidad.
CREATE TABLE IF NOT EXISTS skin_deals (
  id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  champion_name TEXT NOT NULL,
  skin_name TEXT NOT NULL,
  discount_pct INTEGER NOT NULL,
  original_price TEXT,
  discount_price TEXT,
  expires_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Avisos de Clash con inscripción por botones (Voy / Suplente / Paso).
CREATE TABLE IF NOT EXISTS clash_events (
  id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  title TEXT NOT NULL,
  description TEXT,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  starts_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'abierto' CHECK (status IN ('abierto', 'cerrado')),
  reminder_24h_sent INTEGER NOT NULL DEFAULT 0,
  reminder_1h_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  discord_event_id TEXT,
  banner_url TEXT,
  banner_public_id TEXT
);

CREATE TABLE IF NOT EXISTS clash_signups (
  event_id INTEGER NOT NULL REFERENCES clash_events(id) ON DELETE CASCADE,
  discord_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('voy', 'suplente')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (event_id, discord_id)
);

-- Eventos personalizados (/crear-evento): ARAM con amigos, watch party, otros
-- juegos… Asistencia por botones (going_ids/maybe_ids JSONB), evento nativo de
-- Discord (discord_event_id) y avisos 1 h antes / al iniciar (el scheduler
-- deduplica atómicamente con reminded_1h_at / started_announced_at).
CREATE TABLE IF NOT EXISTS custom_events (
  id SERIAL PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  discord_event_id TEXT,
  banner_url TEXT,
  banner_public_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  starts_at TIMESTAMPTZ NOT NULL,
  created_by TEXT NOT NULL,
  going_ids JSONB NOT NULL DEFAULT '[]',
  maybe_ids JSONB NOT NULL DEFAULT '[]',
  reminded_1h_at TIMESTAMPTZ NULL,
  started_announced_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_custom_events_pending
  ON custom_events (status, starts_at);

-- Caché de banners IA alojados en Cloudinary: SHA-256 del contenido de la
-- imagen → URL pública y public_id. Solo se guardan URLs: NUNCA base64 ni
-- BYTEA en PostgreSQL. La tabla es idempotente (CREATE IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS event_banners (
  banner_hash TEXT PRIMARY KEY,
  secure_url TEXT NOT NULL,
  public_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Cooldown de 1 hora por persona de los comentarios sarcásticos de
-- canal de reportes (roastService): un registro por comentario publicado.
-- match_id deduplica por partida (una partida nunca se comenta dos veces).
CREATE TABLE IF NOT EXISTS ai_roast_logs (
  id SERIAL PRIMARY KEY,
  discord_id TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  champion_name TEXT NULL,
  match_id TEXT NULL,
  content TEXT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_roast_logs_discord_created
  ON ai_roast_logs (discord_id, created_at);

CREATE INDEX IF NOT EXISTS idx_ai_roast_logs_match
  ON ai_roast_logs (match_id);

-- Cola del digest anti-spotlight/nocturno de las alertas automáticas de
-- LOLSITO: eventos menores retenidos (franja nocturna America/Bogota, ventana
-- de un solo usuario activo, alert_mode = quiet o límite global del canal)
-- que se publican en un único mensaje resumen SIN menciones cuando hay ≥2
-- jugadores pendientes/activos o al salir de la franja nocturna. Solo texto:
-- las imágenes no forman parte del digest.
CREATE TABLE IF NOT EXISTS pending_digest_events (
  id SERIAL PRIMARY KEY,
  discord_id TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  champion_name TEXT NULL,
  match_id TEXT NULL,
  content TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_digest_unpublished
  ON pending_digest_events (published_at, created_at);

-- Portal web LIGOLEYEN (Fase 1): roster de Clash activo con 5 estandartes
-- (JSONB rol → jugador). El registro inicial 'open' se siembra de forma
-- idempotente al arrancar (ensureClashRosterSeed); solo se guardan URLs.
CREATE TABLE IF NOT EXISTS clash_rosters (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'Clash LIGOLEYEN',
  scheduled_label TEXT NULL,
  slots JSONB NOT NULL DEFAULT '{"TOP":null,"JUNGLE":null,"MIDDLE":null,"BOTTOM":null,"UTILITY":null}',
  status TEXT NOT NULL DEFAULT 'open',
  poster_url TEXT NULL,
  discord_message_id TEXT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Torneos 1v1 ARAM (tournaments / tournament_signups / tournament_matches):
-- el flujo completo se eliminó del bot; las tablas ya no se crean ni se
-- consultan (cualquier copia existente en Neon queda huérfana e intacta).

-- Configuración de canales del bot por función (feature_key). Los IDs fijos del
-- servidor LoL se siembran al arrancar (ON CONFLICT DO NOTHING: los cambios
-- hechos en la BD sobreviven a reinicios de Render).
CREATE TABLE IF NOT EXISTS bot_channels (
  feature_key TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Canales de voz temporales de /buscar-team: persisten en Neon para que el
-- barrido de inactividad (30 s) sobreviva a reinicios de Render y borre también
-- los canales que nunca recibieron visitantes.
CREATE TABLE IF NOT EXISTS temp_voice_channels (
  channel_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  parent_id TEXT,
  owner_id TEXT NOT NULL,
  empty_since TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_temp_voice_empty_since ON temp_voice_channels (empty_since);

-- Salas de voz temporales Join-to-Create de los juegos de la comunidad
-- (Roblox / TFT / Dofus Retro / Valorant): los IDs creados por el bot se
-- registran aquí para sobrevivir a reinicios de Render. Solo se borran canales
-- registrados en esta tabla, de modo que los canales fijos del servidor nunca
-- se tocan (ni siquiera tras un reinicio).
CREATE TABLE IF NOT EXISTS game_voice_rooms (
  channel_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  category_id TEXT,
  announce_channel_id TEXT,
  announce_message_id TEXT,
  empty_since TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Reportes de partidas de VALORANT: historial de partidas con stats detallados.
-- Deduplicación por (match_id, puuid) para evitar reportes duplicados.
CREATE TABLE IF NOT EXISTS valorant_match_reports (
  match_id TEXT NOT NULL,
  puuid TEXT NOT NULL,
  discord_id TEXT NOT NULL,
  game_name TEXT NOT NULL,
  tag_line TEXT NOT NULL,
  map_name TEXT NOT NULL,
  mode TEXT NOT NULL,
  team_id INTEGER NOT NULL,
  win INTEGER NOT NULL,
  kills INTEGER NOT NULL DEFAULT 0,
  deaths INTEGER NOT NULL DEFAULT 0,
  assists INTEGER NOT NULL DEFAULT 0,
  acs INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  rounds_won INTEGER NOT NULL DEFAULT 0,
  rounds_perdidos INTEGER NOT NULL DEFAULT 0,
  agent TEXT NOT NULL,
  played_at BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'ignored', 'baseline')),
  payload_json TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (match_id, puuid)
);

CREATE INDEX IF NOT EXISTS idx_valorant_match_reports_pending
  ON valorant_match_reports (puuid, status, played_at);

-- Estado de rango de VALORANT (solo para usuarios vinculados).
CREATE TABLE IF NOT EXISTS valorant_rank_state (
  puuid TEXT NOT NULL REFERENCES linked_users(puuid) ON DELETE CASCADE ON UPDATE CASCADE,
  tier TEXT NOT NULL,
  division TEXT NOT NULL,
  rank_tier INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (puuid)
);

-- Estado del mensaje vivo de la guía del servidor (canal de información):
-- dedupe de la mención @everyone de la primera publicación y hash SHA-256
-- del contenido publicado para auto-editar solo cuando cambia.
CREATE TABLE IF NOT EXISTS server_info_state (
  guild_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  content_hash TEXT,
  initial_announced BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TEXT NOT NULL
);

-- Dedupe persistente de los avisos de scouting/stack en vivo (¡Stack
-- detectado! / Scouting en Vivo) por partida y canal: evita re-publicaciones
-- cuando la partida sigue en curso (p. ej. tras un reinicio de Render).
CREATE TABLE IF NOT EXISTS live_scout_alerts (
  guild_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  members_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  PRIMARY KEY (guild_id, game_id, channel_id)
);

-- Salas de voz privadas creadas al entrar a CREAR (stacks con solicitud):
-- configuracion del stack (modo, cupos, busqueda de gente) + lifecycle de
-- vacios (empty_since + sweeper de 30 s, mismo patron que temp_voice_channels).
CREATE TABLE IF NOT EXISTS stack_rooms (
  channel_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  leader_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'Clash / Custom',
  looking_for_players INTEGER NOT NULL DEFAULT 1,
  max_slots INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  empty_since TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  announcement_channel_id TEXT,
  announcement_message_id TEXT
);

-- Salas interactivas de /buscar-equipo publicadas en #chat-ligoleyen: cupos
-- por rol en JSONB (slots), botones persistentes (message_id UNIQUE → los
-- botones siguen funcionando aunque el bot se reinicie en Render), cooldown
-- de 10 min del «llamar faltantes» (last_ping_at), póster IA de la escuadra
-- (poster_url, solo URLs) y expiración automática a las 2 h (status).
CREATE TABLE IF NOT EXISTS party_lobbies (
  id SERIAL PRIMARY KEY,
  message_id TEXT UNIQUE NULL,
  channel_id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  target_size INT NOT NULL,
  note TEXT NULL,
  slots JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  last_ping_at TIMESTAMPTZ NULL,
  poster_url TEXT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_party_lobbies_status_created
  ON party_lobbies (status, created_at);

-- Migraciones idempotentes (columnas añadidas a tablas ya existentes en Neon;
-- ADD COLUMN IF NOT EXISTS no-op en bases nuevas donde el CREATE ya las incluye).
ALTER TABLE clash_events ADD COLUMN IF NOT EXISTS discord_event_id TEXT;
-- Atribución de la vinculación + marca única de DM de confirmación con carta
-- de perfil (linkNotificationService).
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS linked_by_discord_id TEXT;
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS link_dm_notified_at TIMESTAMPTZ;
ALTER TABLE stack_rooms ADD COLUMN IF NOT EXISTS announcement_channel_id TEXT;
ALTER TABLE stack_rooms ADD COLUMN IF NOT EXISTS announcement_message_id TEXT;
-- Banner IA de cada evento personalizado (Cloudinary): solo URLs, nunca el
-- binario. banner_public_id permite limpiar el asset al eliminar el evento.
ALTER TABLE custom_events ADD COLUMN IF NOT EXISTS banner_url TEXT;
ALTER TABLE custom_events ADD COLUMN IF NOT EXISTS banner_public_id TEXT;
-- Banner IA de los avisos de Clash (Cloudinary): solo URLs, reutilizadas en los
-- recordatorios 24 h / 1 h del scheduler. banner_public_id permite limpiar.
ALTER TABLE clash_events ADD COLUMN IF NOT EXISTS banner_url TEXT;
ALTER TABLE clash_events ADD COLUMN IF NOT EXISTS banner_public_id TEXT;
-- Texto del comentario sarcástico publicado (muro de posts del portal web):
-- copy generado por GEMINI_TEXT_MODEL junto al registro de cooldown, para que
-- GET /api/posts lo muestre sin volver a generar nada.
ALTER TABLE ai_roast_logs ADD COLUMN IF NOT EXISTS content TEXT;
-- Enlace al hilo del foro de galería (FORUM_GALLERY_CHANNEL_ID) de cada
-- publicación: lo llenan las publicaciones en vivo y el backfill único
-- /migrar-galeria (npm run backfill:forum). NULL = aún no migrado (o
-- publicada solo por el fallback de emergencia del canal).
ALTER TABLE ai_roast_logs ADD COLUMN IF NOT EXISTS forum_thread_id TEXT NULL;
-- Estadísticas clave compactas de cada evento pendiente (KDA, cola, racha):
-- alimentan las líneas del digest con nombre del invocador + stats.
ALTER TABLE pending_digest_events ADD COLUMN IF NOT EXISTS stats_text TEXT NULL;
-- Preferencia de alertas automáticas por usuario (/alertas): normal (alertas
-- con mención), quiet (solo digest sin menciones) u off (sin alertas
-- públicas). Default normal = comportamiento histórico intacto.
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS alert_mode TEXT NOT NULL DEFAULT 'normal';
-- Salas temporales Join-to-Create de juegos: categoría padre (para escanearla
-- al arrancar), anuncio con botón «Pedir permiso» (canal + mensaje) y contador
-- de vacíos (empty_since + temporizador de 30 s, mismo patrón que las tablas
-- de lobbies/stacks). ADD COLUMN IF NOT EXISTS = no-op en bases nuevas.
ALTER TABLE game_voice_rooms ADD COLUMN IF NOT EXISTS category_id TEXT;
ALTER TABLE game_voice_rooms ADD COLUMN IF NOT EXISTS announce_channel_id TEXT;
ALTER TABLE game_voice_rooms ADD COLUMN IF NOT EXISTS announce_message_id TEXT;
ALTER TABLE game_voice_rooms ADD COLUMN IF NOT EXISTS empty_since TIMESTAMPTZ;

-- Columna opcional para Riot ID específico de Valorant (override del linked_users).
-- Cuando un usuario quiere usar un Riot ID diferente solo para Valorant.
-- Migración segura e idempotente: IF NOT EXISTS + DEFAULT NULL (las filas
-- existentes quedan con NULL y conservan su game_name#tag_line de LoL).
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS valorant_riot_id TEXT DEFAULT NULL;
-- PUUID universal de la cuenta secundaria de Valorant (deduplicación: una
-- misma cuenta no puede ser secundaria de dos miembros). NULL = cuenta
-- principal de LoL compartida con Valorant o PUUID aún no resuelto.
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS valorant_puuid TEXT DEFAULT NULL;
-- Vinculación independiente de LoL y VALORANT: las columnas exclusivas de LoL
-- aceptan NULL cuando un miembro se vincula ÚNICAMENTE para VALORANT
-- (/vincular ... juego: valorant). discord_id sigue siendo PRIMARY KEY y
-- puuid conserva UNIQUE (Postgres permite varios NULL en columnas UNIQUE).
-- ALTER COLUMN ... DROP NOT NULL es idempotente (re-ejecutarlo no falla).
ALTER TABLE linked_users ALTER COLUMN puuid DROP NOT NULL;
ALTER TABLE linked_users ALTER COLUMN game_name DROP NOT NULL;
ALTER TABLE linked_users ALTER COLUMN tag_line DROP NOT NULL;
-- Opt-in estricto del poller de VALORANT: solo se escanean los miembros que
-- se vincularon con /vincular juego: valorant o juego: ambos (los jugadores
-- exclusivos de LoL no se escanean ni generan 404 innecesarios en HenrikDev).
-- Backfill idempotente: quien ya tenga valorant_riot_id queda marcado TRUE.
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS valorant_enabled BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE linked_users SET valorant_enabled = TRUE WHERE valorant_riot_id IS NOT NULL AND valorant_enabled = FALSE;

-- Cuenta SECUNDARIA de LoL (hasta 2 cuentas de LoL + 1 de VALORANT por
-- usuario). Columnas independientes del slot principal (puuid,
-- game_name, tag_line) y de VALORANT (valorant_riot_id,
-- valorant_puuid): toda vinculación existente sigue siendo automáticamente
-- el LoL Principal sin re-vincular. NULL = sin cuenta secundaria.
-- Migración segura e idempotente: ADD COLUMN IF NOT EXISTS + DEFAULT NULL.
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS lol_secondary_puuid TEXT DEFAULT NULL;
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS lol_secondary_game_name TEXT DEFAULT NULL;
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS lol_secondary_tag_line TEXT DEFAULT NULL;

-- Índice para búsquedas eficientes de Valorant por puuid y status pendiente.
CREATE INDEX IF NOT EXISTS idx_valorant_match_reports_puuid_status
  ON valorant_match_reports (puuid, status);
CREATE INDEX IF NOT EXISTS idx_valorant_match_reports_match
  ON valorant_match_reports (match_id);
CREATE INDEX IF NOT EXISTS idx_valorant_rank_state_updated
  ON valorant_rank_state (updated_at);

-- Estado de sincronización de los roles automáticos de VALORANT (rango +
-- agente más jugado): marcas de tiempo que espacian el worker periódico
-- (el worker de roles: no re-consulta a todos en cada vuelta) y último
-- valor resuelto para observabilidad. Idempotente (CREATE IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS valorant_role_sync (
  discord_id TEXT PRIMARY KEY,
  rank_synced_at TEXT,
  agent_synced_at TEXT,
  last_rank_tier TEXT,
  last_agent TEXT,
  updated_at TEXT NOT NULL
);

-- Publicaciones del panel de administración (embeds/mensajes enviados o
-- editados desde el portal web /admin): permite re-editar o eliminar el
-- mensaje original en Discord sin necesidad de anotar el message_id a mano.
CREATE TABLE IF NOT EXISTS admin_discord_messages (
  id SERIAL PRIMARY KEY,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE,
  title TEXT,
  payload_json JSONB NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_discord_messages_channel
  ON admin_discord_messages (channel_id);

-- Auditoría de todas las acciones del panel de administración (publicaciones,
-- ediciones, eliminaciones y acciones internas): quién, qué y cuándo.
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id SERIAL PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_name TEXT,
  action TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  detail_json JSONB,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_actor ON admin_audit_logs (actor_id);

-- Configuración activa de la tarjeta de bienvenida del panel /admin
-- (fila ÚNICA id=1): fondo y marco/círculo central opcionales (URLs https,
-- normalmente de Cloudinary \`ligoleyen/welcome\`), texto superior y si el
-- compositor reemplaza al embed clásico en guildMemberAdd. Las auditorías de
-- cada cambio quedan en admin_audit_logs (acciones guardar_bienvenida /
-- probar_bienvenida). Migración segura e idempotente: CREATE IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS discord_welcome_config (
  id INTEGER PRIMARY KEY DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  background_url TEXT,
  frame_url TEXT,
  top_text TEXT NOT NULL DEFAULT 'BIENVENIDO A LIGOLEYEN',
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CONSTRAINT discord_welcome_config_singleton CHECK (id = 1)
);

-- Anuncios automáticos de noticias de League of Legends (worker lolNewsWorker):
-- control de artículos ya procesados para publicar solo los nuevos en el canal
-- de anuncios. \`canonical_url\` (PRIMARY KEY) ignora el locale (es-mx/es-es)
-- para deduplicar equivalentes; \`guid\` es el UUID de Riot (único). \`status\`:
-- \`sembrado\` = historial inicial registrado SIN publicar (política de primer
-- arranque, evita inundar el canal) o \`publicado\` = embed enviado a Discord.
CREATE TABLE IF NOT EXISTS lol_news_announcements (
  canonical_url TEXT PRIMARY KEY,
  guid TEXT UNIQUE,
  source TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  image_url TEXT,
  published_at TEXT,
  channel_id TEXT,
  message_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lol_news_announcements_status
  ON lol_news_announcements (status);
CREATE INDEX IF NOT EXISTS idx_lol_news_announcements_published
  ON lol_news_announcements (published_at);

-- Estado del worker de noticias de LoL (fila única id=1): activación desde el
-- panel /admin, marca de la última revisión y último resultado (diagnóstico).
CREATE TABLE IF NOT EXISTS lol_news_state (
  id INTEGER PRIMARY KEY DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TEXT,
  last_result_json JSONB,
  updated_at TEXT NOT NULL,
  CONSTRAINT lol_news_state_singleton CHECK (id = 1)
);

-- MIGRACIÓN IDEMPOTENTE: las bases existentes conservan la FK obsoleta
-- rank_state_puuid_fkey (CREATE TABLE IF NOT EXISTS no reescribe tablas).
-- Se elimina en cada arranque con IF EXISTS: es segura de repetir y permite
-- guardar rank_state de cuentas secundarias (PUID en lol_secondary_puuid).
ALTER TABLE rank_state DROP CONSTRAINT IF EXISTS rank_state_puuid_fkey;

-- Descripción pública del perfil comunitario (sección Perfiles y Scouting del
-- portal web): texto saneado (máx. 280 caracteres) que el miembro edita con
-- el comando /perfil-bio de Discord o desde el portal web; NULL = sin descripción.
ALTER TABLE linked_users ADD COLUMN IF NOT EXISTS profile_bio TEXT DEFAULT NULL;
`;

const LINKED_USER_INSERT_SQL = `
  INSERT INTO linked_users
    (discord_id, puuid, game_name, tag_line, history_initialized, linked_at, linked_by_discord_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
`;

const RANK_UPSERT_SQL = `
  INSERT INTO rank_state
    (puuid, queue_type, tier, division, league_points, wins, losses, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  ON CONFLICT (puuid, queue_type) DO UPDATE SET
    tier = EXCLUDED.tier,
    division = EXCLUDED.division,
    league_points = EXCLUDED.league_points,
    wins = EXCLUDED.wins,
    losses = EXCLUDED.losses,
    updated_at = EXCLUDED.updated_at
`;

const MATCH_INSERT_SQL = `
  INSERT INTO match_reports
    (match_id, puuid, discord_id, queue_id, champion_id, win, played_at, status, payload_json, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  ON CONFLICT (match_id, puuid) DO NOTHING
`;

interface LinkedUserRecord {
  discord_id: string;
  puuid: string | null;
  game_name: string | null;
  tag_line: string | null;
  history_initialized: number;
  linked_at: string;
  linked_by_discord_id: string | null;
  link_dm_notified_at: Date | string | null;
  alert_mode: string;
  valorant_riot_id: string | null;
  valorant_puuid: string | null;
  valorant_enabled: boolean;
  lol_secondary_puuid: string | null;
  lol_secondary_game_name: string | null;
  lol_secondary_tag_line: string | null;
  profile_bio: string | null;
}

interface PendingDigestEventRecord {
  id: number;
  discord_id: string;
  trigger_type: string;
  champion_name: string | null;
  match_id: string | null;
  content: string;
  display_name: string;
  stats_text: string | null;
  created_at: Date | string;
  published_at: Date | string | null;
}

interface RankStateRecord {
  puuid: string;
  queue_type: string;
  tier: string | null;
  division: string | null;
  league_points: number;
  wins: number;
  losses: number;
  updated_at: string;
}

interface MatchReportRecord {
  match_id: string;
  puuid: string;
  discord_id: string;
  queue_id: number | null;
  champion_id: number | null;
  win: number | null;
  played_at: number | null;
  status: MatchReportStatus;
  payload_json: string | null;
  created_at: string;
  sent_at: string | null;
  attempts: number;
  last_error: string | null;
}

interface CacheEntryRecord {
  value_json: string;
  expires_at: number;
}

interface ScheduledJobRecord {
  job_key: string;
  job_type: ScheduledJobType;
  name: string;
  channel_id: string;
  schedule_kind: ScheduledJobSchedule;
  day_of_week: number | null;
  hour: number;
  minute: number;
  interval_minutes: number | null;
  enabled: number;
  last_run_at: string | null;
}

interface ClashEventRecord {
  id: number;
  title: string;
  description: string | null;
  channel_id: string;
  message_id: string | null;
  starts_at: string;
  created_by: string;
  status: ClashEventStatus;
  reminder_24h_sent: number;
  reminder_1h_sent: number;
  created_at: string;
  discord_event_id: string | null;
  banner_url: string | null;
  banner_public_id: string | null;
}

interface ClashSignupRecord {
  event_id: number;
  discord_id: string;
  role: ClashSignupRole;
}

interface IdRecord {
  id: number;
}

interface BotChannelRecord {
  feature_key: string;
  guild_id: string;
  channel_id: string;
  read_only: number;
  updated_at: string;
}

interface ServerInfoStateRecord {
  guild_id: string;
  channel_id: string;
  message_id: string | null;
  content_hash: string | null;
  initial_announced: boolean;
  updated_at: string;
}

interface LiveScoutAlertRecord {
  guild_id: string;
  game_id: string;
  channel_id: string;
  message_id: string | null;
  members_hash: string | null;
  created_at: Date | string;
  ended_at: Date | null;
}

interface StackRoomRecord {
  channel_id: string;
  guild_id: string;
  leader_id: string;
  mode: string;
  looking_for_players: number;
  max_slots: number;
  status: string;
  empty_since: Date | string | null;
  created_at: Date | string;
  announcement_channel_id: string | null;
  announcement_message_id: string | null;
}

interface PartyLobbyRecord {
  id: number;
  message_id: string | null;
  channel_id: string;
  creator_id: string;
  mode: string;
  target_size: number;
  note: string | null;
  slots: unknown;
  status: string;
  last_ping_at: Date | string | null;
  poster_url: string | null;
  created_at: Date | string;
}

interface ClashRosterRecord {
  id: number;
  title: string;
  scheduled_label: string | null;
  slots: unknown;
  status: string;
  poster_url: string | null;
  discord_message_id: string | null;
  updated_at: Date | string;
}

/** Registro de `ai_roast_logs` para el muro de noticias y el leaderboard web. */
export interface RoastLogRecord {
  id: number;
  discordId: string;
  triggerType: string;
  championName: string | null;
  matchId: string | null;
  /** Copy publicado (muro de posts); null en registros históricos. */
  content: string | null;
  createdAt: string;
  /** Hilo del foro de galería en que se publicó; null = solo canal/fallback. */
  forumThreadId: string | null;
}

/**
 * Fila de `ai_roast_logs` pendiente de migrar al foro de galería (backfill
 * `/migrar-galeria`): registro histórico SIN `forum_thread_id`, cruzado con su
 * vinculación para obtener el nombre visible del digest/post sin menciones.
 */
export interface RoastBackfillRow {
  id: number;
  discordId: string;
  triggerType: string;
  championName: string | null;
  matchId: string | null;
  content: string | null;
  createdAt: string;
  /** `GameName#TAG` desde `linked_users` ('Jugador' si el vínculo ya no existe). */
  displayName: string;
}

interface CustomEventRecord {
  id: number;
  guild_id: string;
  channel_id: string;
  message_id: string | null;
  discord_event_id: string | null;
  title: string;
  description: string | null;
  starts_at: Date | string;
  created_by: string;
  going_ids: unknown;
  maybe_ids: unknown;
  reminded_1h_at: Date | string | null;
  started_announced_at: Date | string | null;
  status: string;
  created_at: Date | string;
  banner_url: string | null;
  banner_public_id: string | null;
}

/** JSONB → string[] (descarta elementos que no sean strings). */
function jsonbToStringArray(valor: unknown): string[] {
  if (!Array.isArray(valor)) return [];
  return valor.filter((item): item is string => typeof item === 'string');
}

/** Claves de cupo válidas de `party_lobbies.slots` (coinciden con `PartySlotKey`). */
const PARTY_LOBBY_SLOT_KEYS: readonly string[] = ['top', 'jg', 'mid', 'adc', 'supp', 'fill'];

/** Estados válidos de `party_lobbies.status`. */
const PARTY_LOBBY_STATUSES: readonly string[] = ['open', 'full', 'closed', 'expired'];

/** JSONB → `Partial<Record<PartySlotKey, string>>` (ignora claves/valores inválidos). */
function parsePartySlots(valor: unknown): PartyLobby['slots'] {
  const slots: PartyLobby['slots'] = {};
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return slots;
  for (const [key, item] of Object.entries(valor as Record<string, unknown>)) {
    if (PARTY_LOBBY_SLOT_KEYS.includes(key) && typeof item === 'string') {
      slots[key as PartySlotKey] = item;
    }
  }
  return slots;
}

/** JSONB → `ClashRosterSlots` (siempre las 5 claves; ignora entradas inválidas). */
export function parseClashSlots(valor: unknown): ClashRosterSlots {
  const slots: ClashRosterSlots = {
    TOP: null,
    JUNGLE: null,
    MIDDLE: null,
    BOTTOM: null,
    UTILITY: null,
  };
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return slots;
  const record = valor as Record<string, unknown>;
  for (const role of CLASH_ROLES) {
    const entry = record[role];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const discordId = typeof item.discordId === 'string' ? item.discordId.trim() : '';
    if (!discordId) continue;
    const slot: ClashSlot = {
      discordId,
      riotId: typeof item.riotId === 'string' ? item.riotId : '',
      tier: typeof item.tier === 'string' && item.tier ? item.tier : null,
      rank: typeof item.rank === 'string' && item.rank ? item.rank : 'Sin elo',
      championName:
        typeof item.championName === 'string' && item.championName ? item.championName : null,
      confirmedAt:
        typeof item.confirmedAt === 'string' && item.confirmedAt
          ? item.confirmedAt
          : new Date().toISOString(),
    };
    slots[role] = slot;
  }
  return slots;
}

/** JSONB `slots` → mapa con las 5 claves vacías (reset atómico de estandartes). */
export const EMPTY_CLASH_SLOTS_JSON =
  '{"TOP":null,"JUNGLE":null,"MIDDLE":null,"BOTTOM":null,"UTILITY":null}';

/** TIMESTAMPTZ (Date | string | null) → ISO string | null. */
function timestamptzToIsoOrNull(valor: Date | string | null): string | null {
  if (valor === null) return null;
  return valor instanceof Date ? valor.toISOString() : String(valor);
}

interface TempVoiceChannelRecord {
  channel_id: string;
  guild_id: string;
  parent_id: string | null;
  owner_id: string;
  empty_since: Date | null;
  created_at: Date;
}

/** Extrae el id de un RETURNING; lanza si la consulta no devolvió filas. */
function firstReturningId(rows: readonly IdRecord[]): number {
  const row = rows[0];
  if (!row) throw new Error('La consulta RETURNING id no devolvió ninguna fila');
  return row.id;
}

export interface WeeklyMatchRow {
  discordId: string;
  win: boolean | null;
  playedAt: number | null;
  payloadJson: string | null;
}

export interface NewMatchReport {
  matchId: string;
  puuid: string;
  discordId: string;
  queueId?: number | null;
  championId?: number | null;
  win?: boolean | null;
  playedAt?: number | null;
  status: MatchReportStatus;
  payloadJson?: string | null;
}

export interface CacheEntry {
  valueJson: string;
  expiresAt: number;
}

function rankParams(rank: RankSnapshot, now: string): unknown[] {
  return [
    rank.puuid,
    rank.queueType,
    rank.tier,
    rank.division,
    rank.leaguePoints,
    rank.wins,
    rank.losses,
    now,
  ];
}

function matchReportParams(report: NewMatchReport, now: string): unknown[] {
  return [
    report.matchId,
    report.puuid,
    report.discordId,
    report.queueId ?? null,
    report.championId ?? null,
    report.win === null || report.win === undefined ? null : report.win ? 1 : 0,
    report.playedAt ?? null,
    report.status,
    report.payloadJson ?? null,
    now,
  ];
}

/**
 * Capa de persistencia sobre PostgreSQL (Neon DB). Mismas tablas, columnas y
 * lógica que la versión SQLite anterior, pero con consultas asíncronas y
 * parámetros posicionales ($1, $2, …).
 */
/** Fila cruda de `game_voice_rooms` (salas temporales Join-to-Create). */
interface GameVoiceRoomRecord {
  channel_id: string;
  guild_id: string;
  owner_id: string;
  category_id: string | null;
  announce_channel_id: string | null;
  announce_message_id: string | null;
  empty_since: Date | null;
}

export class BotDatabase {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
    });
  }

  /** Crea el esquema si no existe. Debe ejecutarse antes de arrancar el bot. */
  async init(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async selectRows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const resultado = await this.pool.query(sql, params);
    return resultado.rows as T[];
  }

  // ── Usuarios vinculados ──────────────────────────────────────────────────

  /**
   * Usuarios vinculados CON cuenta de LoL válida: las filas solo-VALORANT
   * (puuid/game_name/tag_line NULL) se excluyen, de modo que el poller de LoL,
   * los rankings, los lobbies y el resto de consumidores de LoL las ignoren
   * automáticamente. Las filas de VALORANT las consume `listValorantAccounts`.
   */
  async listLinkedUsers(): Promise<LinkedUser[]> {
    const rows = await this.selectRows<LinkedUserRecord>(
      `SELECT * FROM linked_users
        WHERE puuid IS NOT NULL AND game_name IS NOT NULL AND tag_line IS NOT NULL
        ORDER BY linked_at ASC, discord_id ASC`,
    );
    return rows.flatMap((row) => {
      const user = this.mapLinkedUser(row);
      return user ? [user] : [];
    });
  }

  /**
   * Vínculo LoL de un miembro: la fila completa solo si tiene datos de LoL
   * válidos; null si no está vinculado O si está vinculado únicamente a
   * VALORANT (para eso existe `getLinkedAccountByDiscordId`).
   */
  async getLinkedUserByDiscordId(discordId: string): Promise<LinkedUser | null> {
    const rows = await this.selectRows<LinkedUserRecord>(
      'SELECT * FROM linked_users WHERE discord_id = $1',
      [discordId],
    );
    return rows[0] ? this.mapLinkedUser(rows[0]) : null;
  }

  /**
   * Discord IDs de TODOS los miembros vinculados a algún juego (visión
   * MULTI-JUEGO): cuenta de LoL Principal (`puuid`/`game_name`), cuenta de LoL
   * Secundaria (`lol_secondary_puuid`) O cuenta de VALORANT
   * (`valorant_riot_id` / `valorant_enabled = TRUE`). A diferencia de
   * `listLinkedUsers` (vista exclusiva de LoL que excluye las filas
   * solo-VALORANT), aquí cuentan como vinculados tanto los miembros con
   * cuenta de VALORANT propia como los habilitados en el poller. Lo usa
   * `/sin-vincular` para excluir del listado y de los envíos masivos de DM
   * a quien ya tenga algún vínculo.
   */
  async listLinkedDiscordIds(): Promise<string[]> {
    const rows = await this.selectRows<{ discord_id: string }>(
      `SELECT discord_id FROM linked_users
        WHERE puuid IS NOT NULL
           OR game_name IS NOT NULL
           OR lol_secondary_puuid IS NOT NULL
           OR valorant_riot_id IS NOT NULL
           OR valorant_enabled = TRUE`,
    );
    return rows.map((row) => row.discord_id);
  }

  /**
   * Fila completa de `linked_users` de un miembro (vista de BD): incluye las
   * filas solo-VALORANT con los campos de LoL a NULL. La usan los comandos
   * `/vincular` y `/desvincular` y la deduplicación de cuentas de VALORANT.
   */
  async getLinkedAccountByDiscordId(discordId: string): Promise<LinkedAccount | null> {
    const rows = await this.selectRows<LinkedUserRecord>(
      'SELECT * FROM linked_users WHERE discord_id = $1',
      [discordId],
    );
    return rows[0] ? this.mapLinkedAccount(rows[0]) : null;
  }

  /**
   * TODAS las filas de `linked_users` como `LinkedAccount` (vista de BD):
   * incluye las filas solo-VALORANT. Lo usa la sección pública de Perfiles y
   * Scouting del portal web (`GET /api/profiles`), que muestra a todos los
   * miembros con cuentas vinculadas de cualquier juego.
   */
  async listAllLinkedAccounts(): Promise<LinkedAccount[]> {
    const rows = await this.selectRows<LinkedUserRecord>(
      `SELECT * FROM linked_users ORDER BY linked_at ASC, discord_id ASC`,
    );
    return rows.map((row) => this.mapLinkedAccount(row));
  }

  /**
   * Guarda la descripción pública del perfil (`linked_users.profile_bio`).
   * `null` la deja sin descripción. El texto ya llega saneado desde
   * `sanearDescripcionPerfil` (comando `/perfil-bio` o portal web).
   */
  async updateProfileBio(discordId: string, bio: string | null): Promise<void> {
    await this.pool.query('UPDATE linked_users SET profile_bio = $1 WHERE discord_id = $2', [
      bio,
      discordId,
    ]);
  }

  async getLinkedUserByPuuid(puuid: string): Promise<LinkedUser | null> {
    const rows = await this.selectRows<LinkedUserRecord>(
      'SELECT * FROM linked_users WHERE puuid = $1',
      [puuid],
    );
    return rows[0] ? this.mapLinkedUser(rows[0]) : null;
  }

  /**
   * Sustituye el vínculo de un miembro por otra cuenta Riot y guarda su rango inicial.
   * Si `historyInitialized` es true, las últimas partidas se marcan como línea base
   * para no notificar partidas antiguas. Se ejecuta en una transacción.
   *
   * `preserveValorantSecondary` (default true, flujo `juego: lol`): conserva la
   * cuenta de VALORANT ya vinculada del miembro (igual que la preferencia de
   * alertas). En false (flujo `juego: ambos`) la fila nueva nace sin
   * `valorant_riot_id`/`valorant_puuid`: la misma cuenta rige para ambos
   * juegos y cualquier cuenta de VALORANT previa distinta se limpia.
   *
   * La cuenta SECUNDARIA de LoL (`lol_secondary_*`) es un slot independiente:
   * sobrevive a la re-vinculación de la cuenta Principal (se restaura en la
   * fila nueva), salvo que la nueva Principal tenga el MISMO PUID que la
   * secundaria (caso bloqueado antes por `AccountService`).
   */
  async replaceLinkedAccount(
    usuario: Omit<
      LinkedUser,
      | 'historyInitialized'
      | 'linkedAt'
      | 'linkedByDiscordId'
      | 'linkDmNotifiedAt'
      | 'alertMode'
      | 'valorantRiotId'
      | 'valorantPuuid'
      | 'valorantEnabled'
      | 'lolSecondaryPuuid'
      | 'lolSecondaryGameName'
      | 'lolSecondaryTagLine'
      | 'profileBio'
    >,
    ranks: RankSnapshot[],
    baselineMatchIds: string[],
    historyInitialized: boolean,
    linkedByDiscordId: string | null = null,
    preserveValorantSecondary: boolean = true,
  ): Promise<void> {
    // Conserva la preferencia de alertas (/alertas) al re-vincular la cuenta.
    const existing = await this.getLinkedUserByDiscordId(usuario.discordId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // PUIDs principales/secundarios ANTERIORES: su rank_state se limpia
      // explícitamente (la FK ya no cascada). Los rangos de la nueva cuenta
      // principal se re-siembran más abajo con `RANK_UPSERT_SQL`.
      if (existing) {
        await client.query('DELETE FROM rank_state WHERE puuid = ANY($1::text[])', [
          [existing.puuid, existing.lolSecondaryPuuid].filter(
            (puuid): puuid is string => typeof puuid === 'string' && puuid !== '',
          ),
        ]);
      }
      await client.query('DELETE FROM match_reports WHERE discord_id = $1', [usuario.discordId]);
      await client.query('DELETE FROM linked_users WHERE discord_id = $1', [usuario.discordId]);

      const now = new Date().toISOString();
      await client.query(LINKED_USER_INSERT_SQL, [
        usuario.discordId,
        usuario.puuid,
        usuario.gameName,
        usuario.tagLine,
        historyInitialized ? 1 : 0,
        now,
        linkedByDiscordId,
      ]);
      if (existing) {
        await client.query('UPDATE linked_users SET alert_mode = $1 WHERE discord_id = $2', [
          existing.alertMode,
          usuario.discordId,
        ]);
        // La descripción pública del perfil (/perfil-bio y portal web)
        // sobrevive a re-vincular la cuenta (igual que alert_mode): la fila se
        // borra y se re-inserta, así que se restaura explícitamente.
        if (existing.profileBio) {
          await client.query(
            'UPDATE linked_users SET profile_bio = $1 WHERE discord_id = $2',
            [existing.profileBio, usuario.discordId],
          );
        }
        // La cuenta de Valorant sobrevive a re-vincular la cuenta principal
        // (igual que la preferencia de alertas) cuando `preserveValorantSecondary`
        // (flujo `juego: lol`); en `juego: ambos` la fila nueva nace sin cuenta
        // de VALORANT aparte (la misma cuenta rige para ambos juegos).
        if (preserveValorantSecondary && existing.valorantRiotId) {
          await client.query(
            'UPDATE linked_users SET valorant_riot_id = $1, valorant_puuid = $2 WHERE discord_id = $3',
            [existing.valorantRiotId, existing.valorantPuuid, usuario.discordId],
          );
        }
        // El slot secundario de LoL es independiente del slot principal: se
        // conserva al re-vincular la cuenta Principal (nunca se borra por
        // cambiar de cuenta principal). Si la nueva Principal coincide con el
        // PUID de la secundaria, esta se limpia (evita el mismo PUID en ambos
        // slots; `AccountService` ya lo impide antes de llegar aquí).
        if (
          existing.lolSecondaryPuuid &&
          existing.lolSecondaryGameName &&
          existing.lolSecondaryTagLine &&
          existing.lolSecondaryPuuid !== usuario.puuid
        ) {
          await client.query(
            'UPDATE linked_users SET lol_secondary_puuid = $1, lol_secondary_game_name = $2, lol_secondary_tag_line = $3 WHERE discord_id = $4',
            [
              existing.lolSecondaryPuuid,
              existing.lolSecondaryGameName,
              existing.lolSecondaryTagLine,
              usuario.discordId,
            ],
          );
        }
      }

      for (const rank of ranks) {
        await client.query(RANK_UPSERT_SQL, rankParams(rank, now));
      }
      for (const matchId of baselineMatchIds) {
        await client.query(
          MATCH_INSERT_SQL,
          matchReportParams(
            { matchId, puuid: usuario.puuid, discordId: usuario.discordId, status: 'baseline' },
            now,
          ),
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Actualiza la identidad (Riot ID) de un vínculo existente. Guarda quién
   * re-vinculó y reinicia `link_dm_notified_at = NULL` para que el miembro
   * reciba por DM su nueva carta de perfil actualizada.
   */
  async updateLinkedUserIdentity(
    discordId: string,
    gameName: string,
    tagLine: string,
    linkedByDiscordId: string | null = null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE linked_users
       SET game_name = $1, tag_line = $2, linked_by_discord_id = $3, link_dm_notified_at = NULL
       WHERE discord_id = $4`,
      [gameName, tagLine, linkedByDiscordId, discordId],
    );
  }

  /**
   * Sincroniza SOLO la identidad de LoL (`game_name`/`tag_line`) de un vínculo
   * existente desde Account-V1 por PUUID (`riot/account/v1/accounts/by-puuid`):
   * cuando el usuario cambia su Riot ID en Riot, el worker de LoL detecta la
   * diferencia y la persiste SIN tocar los campos de VALORANT
   * (`valorant_riot_id`/`valorant_puuid`/`valorant_enabled`), el historial de
   * partidas ni los rangos. No reinicia `link_dm_notified_at` ni cambia la
   * atribución de vinculación (a diferencia de `updateLinkedUserIdentity`).
   */
  async syncLoLIdentity(discordId: string, gameName: string, tagLine: string): Promise<void> {
    await this.pool.query(
      `UPDATE linked_users
        SET game_name = $1, tag_line = $2
        WHERE discord_id = $3
          AND (game_name IS DISTINCT FROM $1 OR tag_line IS DISTINCT FROM $2)`,
      [gameName, tagLine, discordId],
    );
  }

  /**
   * Refresca SOLO el Riot ID de VALORANT (`valorant_riot_id`) tras un cambio de
   * nick detectado por el poller vía HenrikDev (`by-puuid/account`): nunca toca
   * los datos de LoL (`game_name`/`tag_line`/`puuid`), ni `valorant_puuid`
   * (estable), ni `valorant_enabled`. Los reportes existentes NO se pierden:
   * la deduplicación de `valorant_match_reports` es `match_id + puuid` y el
   * PUUID permanece intacto.
   */
  async updateValorantRiotId(discordId: string, valorantRiotId: string): Promise<void> {
    await this.pool.query(
      `UPDATE linked_users
        SET valorant_riot_id = $1
        WHERE discord_id = $2
          AND valorant_riot_id IS DISTINCT FROM $1`,
      [valorantRiotId, discordId],
    );
  }

  /**
   * Usuarios vinculados a los que aún no se les ha intentado notificar por DM
   * la confirmación (`link_dm_notified_at IS NULL`). Lo consume el backfill
   * de arranque de linkNotificationService.
   */
  async listLinkedUsersPendingDmNotification(): Promise<LinkedUser[]> {
    const rows = await this.selectRows<LinkedUserRecord>(
      `SELECT * FROM linked_users
        WHERE link_dm_notified_at IS NULL
          AND puuid IS NOT NULL AND game_name IS NOT NULL AND tag_line IS NOT NULL
        ORDER BY linked_at ASC`,
    );
    return rows.flatMap((row) => {
      const user = this.mapLinkedUser(row);
      return user ? [user] : [];
    });
  }

  /**
   * Marca `link_dm_notified_at = NOW()`: el DM de confirmación de vinculación
   * ya se intentó una vez (enviado o DMs cerrados) y no debe reintentarse.
   */
  async markLinkDmNotified(discordId: string): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET link_dm_notified_at = NOW() WHERE discord_id = $1',
      [discordId],
    );
  }

  async setHistoryInitialized(puuid: string, initialized: boolean): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET history_initialized = $1 WHERE puuid = $2',
      [initialized ? 1 : 0, puuid],
    );
  }

  /**
   * Elimina el vínculo de un miembro (LoL y/o VALORANT): borra su historial de
   * partidas y su registro en linked_users (rank_state se elimina en cascada
   * por la FK ON DELETE CASCADE). Devuelve la fila tal como estaba
   * (`LinkedAccount`: los campos de LoL pueden ser NULL en filas solo de
   * VALORANT), o null si no tenía vínculo.
   */
  async unlinkAccount(discordId: string): Promise<LinkedAccount | null> {
    const existing = await this.getLinkedAccountByDiscordId(discordId);
    if (!existing) return null;
    // La FK ya no cascada sobre rank_state (guarda PUIDs de secundarias):
    // limpieza explícita del rank_state del miembro (principal + secundaria)
    // ANTES de borrar la fila de linked_users.
    await this.borrarRankStatesDePuids([existing.puuid, existing.lolSecondaryPuuid]);
    await this.pool.query('DELETE FROM match_reports WHERE discord_id = $1', [discordId]);
    await this.pool.query('DELETE FROM linked_users WHERE discord_id = $1', [discordId]);
    return existing;
  }

  /**
   * UPSERT del vínculo de VALORANT por `discord_id`: guarda `valorant_riot_id`
   * y `valorant_puuid` SIN tocar los datos de LoL. Si el miembro todavía no
   * tiene fila, la crea con las columnas de LoL a NULL (vinculado únicamente a
   * VALORANT). `discord_id` es PRIMARY KEY: el conflicto se resuelve
   * actualizando solo los campos de VALORANT.
   */
  async upsertValorantOnlyAccount(
    discordId: string,
    valorantRiotId: string,
    valorantPuuid: string | null,
    linkedByDiscordId: string | null = null,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO linked_users
         (discord_id, valorant_riot_id, valorant_puuid, valorant_enabled, linked_at, linked_by_discord_id)
       VALUES ($1, $2, $3, TRUE, $4, $5)
       ON CONFLICT (discord_id) DO UPDATE SET
         valorant_riot_id = EXCLUDED.valorant_riot_id,
         valorant_puuid = EXCLUDED.valorant_puuid,
         valorant_enabled = TRUE,
         linked_by_discord_id = EXCLUDED.linked_by_discord_id`,
      [discordId, valorantRiotId, valorantPuuid, new Date().toISOString(), linkedByDiscordId],
    );
  }

  /**
   * Opt-in estricto del poller de VALORANT (`linked_users.valorant_enabled`):
   * solo con TRUE el poller escanea la cuenta. Lo gestiona `AccountService`
   * según la opción `juego` de `/vincular` (valorant/ambos → TRUE; lol →
   * FALSE salvo que conserve `valorant_riot_id`).
   */
  async setValorantEnabled(discordId: string, enabled: boolean): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET valorant_enabled = $1 WHERE discord_id = $2',
      [enabled, discordId],
    );
  }

  /**
   * Guarda la cuenta secundaria de Valorant de un miembro (`valorant_riot_id` +
   * `valorant_puuid`) SIN tocar su cuenta principal de LoL. `valorantPuuid`
   * puede ser null si la API de Valorant no estuvo disponible al validar.
   */
  async setValorantSecondaryAccount(
    discordId: string,
    valorantRiotId: string,
    valorantPuuid: string | null,
  ): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET valorant_riot_id = $1, valorant_puuid = $2 WHERE discord_id = $3',
      [valorantRiotId, valorantPuuid, discordId],
    );
  }

  /**
   * Quita SOLO la cuenta secundaria de Valorant (`valorant_riot_id`/
   * `valorant_puuid` a NULL). La cuenta principal de LoL, su historial y sus
   * rangos quedan intactos.
   */
  async clearValorantSecondaryAccount(discordId: string): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET valorant_riot_id = NULL, valorant_puuid = NULL WHERE discord_id = $1',
      [discordId],
    );
  }

  /** Dueño actual de un PUUID de Valorant como cuenta secundaria (deduplicación). */
  async getLinkedUserByValorantPuuid(puuid: string): Promise<LinkedUser | null> {
    const rows = await this.selectRows<LinkedUserRecord>(
      'SELECT * FROM linked_users WHERE valorant_puuid = $1',
      [puuid],
    );
    return rows[0] ? this.mapLinkedUser(rows[0]) : null;
  }

  // ── Cuenta secundaria de LoL (`lol_secondary_*`) ─────────────────────────

  /**
   * Dueño actual del PUID registrado como cuenta SECUNDARIA de LoL
   * (deduplicación: una misma cuenta no puede ser secundaria de dos miembros).
   * Devuelve solo el `discord_id` del dueño: funciona también para filas
   * solo-VALORANT que tienen una secundaria de LoL (sin cuenta Principal).
   */
  async getLinkedDiscordIdByLolSecondaryPuuid(puuid: string): Promise<string | null> {
    const rows = await this.selectRows<{ discord_id: string }>(
      'SELECT discord_id FROM linked_users WHERE lol_secondary_puuid = $1',
      [puuid],
    );
    return rows[0]?.discord_id ?? null;
  }

  /**
   * Guarda (o actualiza) la cuenta SECUNDARIA de LoL de un miembro
   * (`lol_secondary_puuid`/`lol_secondary_game_name`/`lol_secondary_tag_line`)
   * SIN tocar el slot principal de LoL ni el de VALORANT. Si el miembro aún
   * no tiene fila, la crea (caso: vinculado solo a VALORANT que además añade
   * una cuenta secundaria de LoL).
   */
  async upsertLolSecondaryAccount(
    discordId: string,
    puuid: string,
    gameName: string,
    tagLine: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO linked_users
         (discord_id, lol_secondary_puuid, lol_secondary_game_name, lol_secondary_tag_line, linked_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (discord_id) DO UPDATE SET
         lol_secondary_puuid = EXCLUDED.lol_secondary_puuid,
         lol_secondary_game_name = EXCLUDED.lol_secondary_game_name,
         lol_secondary_tag_line = EXCLUDED.lol_secondary_tag_line`,
      [discordId, puuid, gameName, tagLine, new Date().toISOString()],
    );
  }

  /**
   * Quita SOLO la cuenta secundaria de LoL (las 3 columnas a NULL). El slot
   * principal de LoL, el de VALORANT, el historial y los rangos quedan intactos.
   */
  async clearLolSecondaryAccount(discordId: string): Promise<void> {
    await this.pool.query(
      `UPDATE linked_users
         SET lol_secondary_puuid = NULL,
             lol_secondary_game_name = NULL,
             lol_secondary_tag_line = NULL
       WHERE discord_id = $1`,
      [discordId],
    );
  }

  /**
   * Promueve la cuenta SECUNDARIA de LoL a principal (desvinculación del slot
   * principal desde el panel de vinculación): copia `lol_secondary_*` a
   * `puuid`/`game_name`/`tag_line`, limpia el slot secundario y marca el
   * historial como línea base (el poller ya venía sondeando ese PUID como
   * secundaria, así que no se spamean partidas retroactivas). Los reportes de
   * partidas del PUID principal anterior se eliminan (ese slot se desvinculó).
   * Los slots de VALORANT y el rol de verificado NO se tocan.
   *
   * Devuelve la fila tal como estaba antes de la promoción (o null si el
   * miembro no tiene fila). Si no hay secundaria que promover, no cambia nada
   * y devuelve la fila actual.
   */
  async promoteLolSecondaryToPrimary(discordId: string): Promise<LinkedAccount | null> {
    const existing = await this.getLinkedAccountByDiscordId(discordId);
    if (!existing) return null;
    if (
      existing.lolSecondaryPuuid === null ||
      existing.lolSecondaryGameName === null ||
      existing.lolSecondaryTagLine === null
    ) {
      return existing;
    }
    await this.pool.query(
      `UPDATE linked_users
          SET puuid = lol_secondary_puuid,
              game_name = lol_secondary_game_name,
              tag_line = lol_secondary_tag_line,
              history_initialized = 1,
              lol_secondary_puuid = NULL,
              lol_secondary_game_name = NULL,
              lol_secondary_tag_line = NULL
        WHERE discord_id = $1`,
      [discordId],
    );
    if (existing.puuid !== null) {
      await this.pool.query(
        'DELETE FROM match_reports WHERE discord_id = $1 AND puuid = $2',
        [discordId, existing.puuid],
      );
    }
    return existing;
  }

  /**
   * Limpia SOLO el slot principal de LoL (`puuid`/`game_name`/`tag_line` a
   * NULL) y borra los reportes de partidas de ese PUID (el worker dejó de
   * sondearlo). Los slots de VALORANT y LoL Secundaria quedan intactos. No
   * elimina la fila: si al final no queda ningún vínculo (sin VALORANT ni
   * secundaria), el llamador debe borrarla entera (`unlinkAccount`).
   */
  async clearLolPrimaryAccount(discordId: string): Promise<void> {
    const existing = await this.getLinkedAccountByDiscordId(discordId);
    if (!existing || existing.puuid === null) return;
    await this.pool.query(
      'UPDATE linked_users SET puuid = NULL, game_name = NULL, tag_line = NULL WHERE discord_id = $1',
      [discordId],
    );
    await this.pool.query(
      'DELETE FROM match_reports WHERE discord_id = $1 AND puuid = $2',
      [discordId, existing.puuid],
    );
  }

  /**
   * Sincroniza SOLO la identidad (Riot ID) de la cuenta secundaria de LoL
   * desde Account-V1 por PUUID: cuando el usuario cambia su `Nombre#TAG` en
   * Riot, el worker lo detecta y lo persiste SIN tocar el slot principal, el
   * de VALORANT, el historial ni los rangos.
   */
  async syncLolSecondaryIdentity(
    discordId: string,
    gameName: string,
    tagLine: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE linked_users
         SET lol_secondary_game_name = $1, lol_secondary_tag_line = $2
       WHERE discord_id = $3
         AND lol_secondary_puuid IS NOT NULL
         AND (lol_secondary_game_name IS DISTINCT FROM $1
              OR lol_secondary_tag_line IS DISTINCT FROM $2)`,
      [gameName, tagLine, discordId],
    );
  }

  /**
   * Cuentas secundarias de LoL que monitorea el poller: una entrada por
   * miembro con `lol_secondary_puuid` registrada (la identidad de VALORANT y
   * el slot principal no se tocan). El poller de LoL sondea cada PUID y
   * deduplica los reportes por `(match_id, puuid)`.
   */
  async listLolSecondaryAccounts(): Promise<
    { discordId: string; puuid: string; gameName: string; tagLine: string }[]
  > {
    const rows = await this.selectRows<{
      discord_id: string;
      lol_secondary_puuid: string;
      lol_secondary_game_name: string;
      lol_secondary_tag_line: string;
    }>(
      `SELECT discord_id, lol_secondary_puuid, lol_secondary_game_name, lol_secondary_tag_line
         FROM linked_users
        WHERE lol_secondary_puuid IS NOT NULL`,
    );
    return rows.map((row) => ({
      discordId: row.discord_id,
      puuid: row.lol_secondary_puuid,
      gameName: row.lol_secondary_game_name,
      tagLine: row.lol_secondary_tag_line,
    }));
  }

  // ── Rangos (estado confirmado por el worker) ─────────────────────────────

  async getRankState(puuid: string, queueType: string): Promise<RankSnapshot | null> {
    const rows = await this.selectRows<RankStateRecord>(
      'SELECT * FROM rank_state WHERE puuid = $1 AND queue_type = $2',
      [puuid, queueType],
    );
    return rows[0] ? this.mapRankState(rows[0]) : null;
  }

  async saveRankState(rank: RankSnapshot): Promise<void> {
    await this.pool.query(RANK_UPSERT_SQL, rankParams(rank, new Date().toISOString()));
  }

  /**
   * Borra las filas de `rank_state` de los PUIDs dados. Necesaria desde que a
   * `rank_state` se le quitó la FK a `linked_users(puuid)` (no podía
   * representar el PUID de las cuentas secundarias `lol_secondary_puuid`):
   * la limpieza en cascada que aportaba la FK se hace ahora explícita al
   * desvincular o re-vincular. PUIDs vacíos/null se ignoran.
   */
  async borrarRankStatesDePuids(puids: readonly (string | null)[]): Promise<void> {
    const validos = puids.filter((puuid): puuid is string => typeof puuid === 'string' && puuid !== '');
    if (validos.length === 0) return;
    await this.pool.query('DELETE FROM rank_state WHERE puuid = ANY($1::text[])', [validos]);
  }

  // ── Historial de partidas ────────────────────────────────────────────────

  async getMatchReport(matchId: string, puuid: string): Promise<MatchReportRow | null> {
    const rows = await this.selectRows<MatchReportRecord>(
      'SELECT * FROM match_reports WHERE match_id = $1 AND puuid = $2',
      [matchId, puuid],
    );
    return rows[0] ? this.mapMatchReport(rows[0]) : null;
  }

  /** True si ya existe algún reporte para este gameId (dedup del detector global de stacks). */
  async existsMatchReportForGame(matchId: string): Promise<boolean> {
    const rows = await this.selectRows<{ any_report: boolean }>(
      'SELECT COUNT(*) > 0 AS any_report FROM match_reports WHERE match_id = $1',
      [matchId],
    );
    return rows[0]?.any_report === true;
  }

  /** Devuelve true si insertó el registro; false si ya existía. */
  async insertMatchReport(report: NewMatchReport): Promise<boolean> {
    const resultado = await this.pool.query(
      MATCH_INSERT_SQL,
      matchReportParams(report, new Date().toISOString()),
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  async listPendingMatchReports(puuid: string): Promise<MatchReportRow[]> {
    const rows = await this.selectRows<MatchReportRecord>(
      `SELECT * FROM match_reports
       WHERE puuid = $1 AND status = 'pending'
       ORDER BY COALESCE(played_at, 0) ASC, created_at ASC, match_id ASC`,
      [puuid],
    );
    return rows.map((row) => this.mapMatchReport(row));
  }

  /**
   * Historial de resultados conocido, del más reciente al más antiguo.
   * Solo incluye partidas con resultado y fecha (rachas y detección de cambios).
   */
  async listMatchHistory(puuid: string, limit = 20): Promise<MatchReportRow[]> {
    const rows = await this.selectRows<MatchReportRecord>(
      `SELECT * FROM match_reports
       WHERE puuid = $1 AND win IS NOT NULL AND played_at IS NOT NULL
       ORDER BY played_at DESC, created_at DESC
       LIMIT $2`,
      [puuid, limit],
    );
    return rows.map((row) => this.mapMatchReport(row));
  }

  /**
   * Historial de LoL PAGINADO del perfil público: misma consulta que
   * `listMatchHistory` (solo partidas con resultado y fecha) más OFFSET y el
   * TOTAL de partidas, para la paginación de `GET /api/profiles/:discordId`.
   */
  async listMatchHistoryPaginado(
    puuid: string,
    limite: number,
    offset = 0,
  ): Promise<{ partidas: MatchReportRow[]; total: number }> {
    const [rows, totales] = await Promise.all([
      this.selectRows<MatchReportRecord>(
        `SELECT * FROM match_reports
         WHERE puuid = $1 AND win IS NOT NULL AND played_at IS NOT NULL
         ORDER BY played_at DESC, created_at DESC
         LIMIT $2 OFFSET $3`,
        [puuid, limite, offset],
      ),
      this.selectRows<{ total: number }>(
        `SELECT COUNT(*) AS total FROM match_reports
         WHERE puuid = $1 AND win IS NOT NULL AND played_at IS NOT NULL`,
        [puuid],
      ),
    ]);
    return {
      partidas: rows.map((row) => this.mapMatchReport(row)),
      total: totales[0]?.total ?? 0,
    };
  }

  /** Completa las estadísticas de una partida de línea base ya registrada. */
  async updateMatchReportStats(
    matchId: string,
    puuid: string,
    stats: {
      queueId: number;
      championId: number;
      win: boolean;
      playedAt: number;
      payloadJson: string | null;
    },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE match_reports
       SET queue_id = $1, champion_id = $2, win = $3, played_at = $4, payload_json = COALESCE($5, payload_json)
       WHERE match_id = $6 AND puuid = $7`,
      [
        stats.queueId,
        stats.championId,
        stats.win ? 1 : 0,
        stats.playedAt,
        stats.payloadJson,
        matchId,
        puuid,
      ],
    );
  }

  /** Marca una partida como no notificable (por ejemplo, remake o cola no clasificatoria). */
  async markMatchReportIgnored(matchId: string, puuid: string, discordId: string): Promise<void> {
    await this.pool.query(
      MATCH_INSERT_SQL,
      matchReportParams(
        { matchId, puuid, discordId, status: 'ignored' },
        new Date().toISOString(),
      ),
    );
  }

  async markMatchReportSent(matchId: string, puuid: string): Promise<void> {
    await this.pool.query(
      `UPDATE match_reports
       SET status = 'sent', sent_at = $1, last_error = NULL
       WHERE match_id = $2 AND puuid = $3 AND status = 'pending'`,
      [new Date().toISOString(), matchId, puuid],
    );
  }

  async markMatchReportFailed(matchId: string, puuid: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE match_reports
       SET attempts = attempts + 1, last_error = $1
       WHERE match_id = $2 AND puuid = $3 AND status = 'pending'`,
      [error.slice(0, 500), matchId, puuid],
    );
  }

  // ── Caché persistente ────────────────────────────────────────────────────

  async getCacheEntry(key: string): Promise<CacheEntry | null> {
    const rows = await this.selectRows<CacheEntryRecord>(
      'SELECT value_json, expires_at FROM api_cache WHERE cache_key = $1',
      [key],
    );
    return rows[0] ? { valueJson: rows[0].value_json, expiresAt: rows[0].expires_at } : null;
  }

  async setCacheEntry(key: string, valueJson: string, expiresAt: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO api_cache (cache_key, value_json, expires_at, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (cache_key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         expires_at = EXCLUDED.expires_at,
         updated_at = EXCLUDED.updated_at`,
      [key, valueJson, expiresAt, new Date().toISOString()],
    );
  }

  async deleteCacheEntry(key: string): Promise<void> {
    await this.pool.query('DELETE FROM api_cache WHERE cache_key = $1', [key]);
  }

  async deleteExpiredCache(nowMs: number = Date.now()): Promise<number> {
    const resultado = await this.pool.query('DELETE FROM api_cache WHERE expires_at <= $1', [nowMs]);
    return resultado.rowCount ?? 0;
  }

  // ── Canales del bot (bot_channels) ───────────────────────────────────────

  /**
   * Precarga los IDs fijos del servidor LoL de forma idempotente: solo inserta
   * los feature_key que no existen (`ON CONFLICT DO NOTHING`), por lo que
   * NUNCA pisa configuraciones existentes — ni overrides válidos del admin ni
   * canales obsoletos (estos últimos los corrige `saneamientoCanalesReportes`
   * en el mismo arranque, antes de cualquier publicación).
   */
  async ensureDefaultBotChannels(guildId: string): Promise<void> {
    const defaults: Array<[string, string]> = [
      ['rank_alerts', FIXED_LOL_CHANNEL_IDS.rankAlerts],
      ['match_reports', FIXED_LOL_CHANNEL_IDS.matchReports],
      ['events_hub', FIXED_LOL_CHANNEL_IDS.eventsHub],
      ['voice_category', FIXED_LOL_CHANNEL_IDS.voiceCategory],
      // Canal de anuncios de noticias de LoL (worker `lolNewsWorker`): se
      // siembra SOLO si no existe (ON CONFLICT DO NOTHING), por lo que nunca
      // pisa un cambio del admin ni toca rank_alerts/match_reports/chat.
      ['lol_news', LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID],
    ];
    const now = new Date().toISOString();
    for (const [featureKey, channelId] of defaults) {
      await this.pool.query(
        `INSERT INTO bot_channels (feature_key, guild_id, channel_id, read_only, updated_at)
         VALUES ($1, $2, $3, 0, $4)
         ON CONFLICT (feature_key) DO NOTHING`,
        [featureKey, guildId, channelId, now],
      );
    }
  }

  /**
   * Saneamiento IDEMPOTENTE de los canales de alertas/reportes al arrancar.
   * Migra a `canalNuevo` (`CANAL_ALERTAS_REPORTES_ID`) las referencias
   * residuales de `bot_channels` y `scheduled_jobs`:
   *
   * 1. Canal OBSOLETO roto (`1557880079407906909`): CUALQUIER fila que lo
   *    apunte migra (ningún flujo legítimo lo usa ya).
   * 2. Chat general (`1557880018032402503`): solo las filas de alertas/
   *    reportes que quedaron ahí por la migración intermedia anterior —
   *    `feature_key` de reportes/alertas en `bot_channels` y el job
   *    `weekly_report` en `scheduled_jobs`. Los usos legítimos del chat
   *    general (stacks, ranking web, etc.) NO se tocan.
   *
   * Idempotente: tras la primera pasada no quedan coincidencias (0 filas).
   * Devuelve el número de filas actualizadas por tabla. El arranque la envuelve
   * en `.catch` con log: nunca rompe el ciclo ni inunda logs (el canal destino
   * inexistente se tolera después con 10003 en `matchWorker`).
   */
  async saneamientoCanalesReportes(
    canalObsoleto: string,
    canalChatGeneral: string,
    canalNuevo: string,
  ): Promise<{ botChannels: number; scheduledJobs: number }> {
    const ahora = new Date().toISOString();
    const botChannels = await this.pool.query(
      `UPDATE bot_channels
          SET channel_id = $3, updated_at = $4
        WHERE channel_id = $1
           OR (channel_id = $2
               AND feature_key IN ('rank_alerts', 'match_reports', 'valorant_reports'))`,
      [canalObsoleto, canalChatGeneral, canalNuevo, ahora],
    );
    const scheduledJobs = await this.pool.query(
      `UPDATE scheduled_jobs
          SET channel_id = $3, updated_at = $4
        WHERE channel_id = $1
           OR (channel_id = $2 AND job_type = 'weekly_report')`,
      [canalObsoleto, canalChatGeneral, canalNuevo, ahora],
    );
    return {
      botChannels: botChannels.rowCount ?? 0,
      scheduledJobs: scheduledJobs.rowCount ?? 0,
    };
  }

  async getBotChannel(featureKey: string): Promise<BotChannelConfig | null> {
    const rows = await this.selectRows<BotChannelRecord>(
      'SELECT * FROM bot_channels WHERE feature_key = $1',
      [featureKey],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      featureKey: row.feature_key,
      guildId: row.guild_id,
      channelId: row.channel_id,
      readOnly: row.read_only === 1,
    };
  }

  async setBotChannel(
    featureKey: string,
    guildId: string,
    channelId: string,
    readOnly: boolean,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO bot_channels (feature_key, guild_id, channel_id, read_only, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (feature_key) DO UPDATE SET
         guild_id = EXCLUDED.guild_id,
         channel_id = EXCLUDED.channel_id,
         read_only = EXCLUDED.read_only,
         updated_at = EXCLUDED.updated_at`,
      [featureKey, guildId, channelId, readOnly ? 1 : 0, new Date().toISOString()],
    );
  }

  // ── Estado del mensaje vivo de la guía (server_info_state) ────────────────

  async getServerInfoState(guildId: string): Promise<ServerInfoState | null> {
    const rows = await this.selectRows<ServerInfoStateRecord>(
      'SELECT * FROM server_info_state WHERE guild_id = $1',
      [guildId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      guildId: row.guild_id,
      channelId: row.channel_id,
      messageId: row.message_id,
      contentHash: row.content_hash,
      initialAnnounced: row.initial_announced === true,
      updatedAt: row.updated_at,
    };
  }

  async setServerInfoState(state: {
    guildId: string;
    channelId: string;
    messageId: string | null;
    contentHash: string | null;
    initialAnnounced: boolean;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO server_info_state (guild_id, channel_id, message_id, content_hash, initial_announced, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (guild_id) DO UPDATE SET
         channel_id = EXCLUDED.channel_id,
         message_id = EXCLUDED.message_id,
         content_hash = EXCLUDED.content_hash,
         initial_announced = EXCLUDED.initial_announced,
         updated_at = EXCLUDED.updated_at`,
      [
        state.guildId,
        state.channelId,
        state.messageId,
        state.contentHash,
        state.initialAnnounced,
        new Date().toISOString(),
      ],
    );
  }

  // ── Avisos de scouting en vivo (live_scout_alerts) ────────────────────────

  /** ¿Ya existe un aviso activo (`ended_at IS NULL`) para esta partida+canal? */
  async findActiveLiveScoutAlert(
    guildId: string,
    gameId: string,
    channelId: string,
  ): Promise<LiveScoutAlert | null> {
    const rows = await this.selectRows<LiveScoutAlertRecord>(
      `SELECT * FROM live_scout_alerts
       WHERE guild_id = $1 AND game_id = $2 AND channel_id = $3 AND ended_at IS NULL`,
      [guildId, gameId, channelId],
    );
    const row = rows[0];
    return row ? this.mapLiveScoutAlert(row) : null;
  }

  /**
   * Registra el aviso publicado. Si el conflict de PK caía sobre un aviso
   * cerrado (partida re-avistada), lo reactiva (`ended_at = NULL`).
   */
  async recordLiveScoutAlert(alert: {
    guildId: string;
    gameId: string;
    channelId: string;
    messageId: string | null;
    membersHash: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO live_scout_alerts (guild_id, game_id, channel_id, message_id, members_hash, created_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (guild_id, game_id, channel_id) DO UPDATE SET
         message_id = EXCLUDED.message_id,
         members_hash = EXCLUDED.members_hash,
         created_at = EXCLUDED.created_at,
         ended_at = NULL`,
      [alert.guildId, alert.gameId, alert.channelId, alert.messageId, alert.membersHash],
    );
  }

  /** Todos los avisos activos (`ended_at IS NULL`), para el cierre del worker. */
  async listActiveLiveScoutAlerts(): Promise<LiveScoutAlert[]> {
    const rows = await this.selectRows<LiveScoutAlertRecord>(
      'SELECT * FROM live_scout_alerts WHERE ended_at IS NULL',
    );
    return rows.map((row) => this.mapLiveScoutAlert(row));
  }

  /** Marca `ended_at = NOW()`: cierre limpio de la partida del aviso. */
  async endLiveScoutAlert(guildId: string, gameId: string, channelId: string): Promise<void> {
    await this.pool.query(
      `UPDATE live_scout_alerts SET ended_at = NOW()
       WHERE guild_id = $1 AND game_id = $2 AND channel_id = $3 AND ended_at IS NULL`,
      [guildId, gameId, channelId],
    );
  }

  // ── Salas privadas de stack (stack_rooms) ─────────────────────────────────

  async createStackRoom(room: {
    channelId: string;
    guildId: string;
    leaderId: string;
    mode: string;
    lookingForPlayers: boolean;
    maxSlots: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO stack_rooms (channel_id, guild_id, leader_id, mode, looking_for_players, max_slots, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'open', NOW())
       ON CONFLICT (channel_id) DO NOTHING`,
      [
        room.channelId,
        room.guildId,
        room.leaderId,
        room.mode,
        room.lookingForPlayers ? 1 : 0,
        room.maxSlots,
      ],
    );
  }

  async getStackRoom(channelId: string): Promise<StackRoom | null> {
    const rows = await this.selectRows<StackRoomRecord>(
      'SELECT * FROM stack_rooms WHERE channel_id = $1',
      [channelId],
    );
    const row = rows[0];
    return row ? this.mapStackRoom(row) : null;
  }

  /** Todas las salas registradas (cualquier estado), para el registro en memoria. */
  async listStackRooms(): Promise<StackRoom[]> {
    const rows = await this.selectRows<StackRoomRecord>('SELECT * FROM stack_rooms');
    return rows.map((row) => this.mapStackRoom(row));
  }

  async updateStackRoomConfig(
    channelId: string,
    config: {
      mode: string;
      lookingForPlayers: boolean;
      maxSlots: number;
      status: 'open' | 'closed';
    },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE stack_rooms
       SET mode = $1, looking_for_players = $2, max_slots = $3, status = $4
       WHERE channel_id = $5`,
      [config.mode, config.lookingForPlayers ? 1 : 0, config.maxSlots, config.status, channelId],
    );
  }

  /** Guarda dónde se publicó la tarjeta del grupo (canal + mensaje de anuncio). */
  async setStackRoomAnnouncement(
    channelId: string,
    announcementChannelId: string,
    announcementMessageId: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE stack_rooms
       SET announcement_channel_id = $1, announcement_message_id = $2
       WHERE channel_id = $3`,
      [announcementChannelId, announcementMessageId, channelId],
    );
  }

  /** La sala quedó vacía: empieza a contar la inactividad. */
  async markStackRoomEmpty(channelId: string): Promise<void> {
    await this.pool.query(
      'UPDATE stack_rooms SET empty_since = NOW() WHERE channel_id = $1',
      [channelId],
    );
  }

  /** Entró alguien: el contador de inactividad se reinicia. */
  async clearStackRoomEmpty(channelId: string): Promise<void> {
    await this.pool.query('UPDATE stack_rooms SET empty_since = NULL WHERE channel_id = $1', [
      channelId,
    ]);
  }

  /** Salas vacías durante al menos `idleMs` (para el sweeper de 30 s). */
  async listStackRoomsIdle(idleMs: number): Promise<StackRoom[]> {
    const rows = await this.selectRows<StackRoomRecord>(
      `SELECT * FROM stack_rooms
       WHERE empty_since IS NOT NULL
         AND empty_since <= NOW() - ($1::bigint * INTERVAL '1 millisecond')`,
      [idleMs],
    );
    return rows.map((row) => this.mapStackRoom(row));
  }

  async deleteStackRoom(channelId: string): Promise<void> {
    await this.pool.query('DELETE FROM stack_rooms WHERE channel_id = $1', [channelId]);
  }

  // ── Salas interactivas de /buscar-equipo (party_lobbies) ───────────────────

  /** Inserta una sala nueva (status `open`) y devuelve su `id`. */
  async createPartyLobby(lobby: {
    channelId: string;
    creatorId: string;
    mode: string;
    targetSize: number;
    note: string | null;
    slots: PartyLobby['slots'];
  }): Promise<number> {
    const rows = await this.selectRows<IdRecord>(
      `INSERT INTO party_lobbies (channel_id, creator_id, mode, target_size, note, slots, status)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'open')
       RETURNING id`,
      [
        lobby.channelId,
        lobby.creatorId,
        lobby.mode,
        lobby.targetSize,
        lobby.note,
        JSON.stringify(lobby.slots),
      ],
    );
    return firstReturningId(rows);
  }

  /**
   * Sala cuyo embed es `messageId`. Es la consulta que enrutan TODOS los
   * botones `lobby:*`: el estado vive en Neon, así que los botones siguen
   * funcionando aunque el bot se reinicie en Render.
   */
  async getPartyLobbyByMessageId(messageId: string): Promise<PartyLobby | null> {
    const rows = await this.selectRows<PartyLobbyRecord>(
      'SELECT * FROM party_lobbies WHERE message_id = $1',
      [messageId],
    );
    return rows[0] ? this.mapPartyLobby(rows[0]) : null;
  }

  async getPartyLobbyById(id: number): Promise<PartyLobby | null> {
    const rows = await this.selectRows<PartyLobbyRecord>(
      'SELECT * FROM party_lobbies WHERE id = $1',
      [id],
    );
    return rows[0] ? this.mapPartyLobby(rows[0]) : null;
  }

  /** Guarda el id del mensaje del embed publicado (lo buscan los botones). */
  async setPartyLobbyMessageId(id: number, messageId: string): Promise<void> {
    await this.pool.query('UPDATE party_lobbies SET message_id = $1 WHERE id = $2', [
      messageId,
      id,
    ]);
  }

  /** Sustituye el mapa completo de cupos (rol → Discord id). */
  async updatePartyLobbySlots(id: number, slots: PartyLobby['slots']): Promise<void> {
    await this.pool.query('UPDATE party_lobbies SET slots = $1::jsonb WHERE id = $2', [
      JSON.stringify(slots),
      id,
    ]);
  }

  /**
   * Transición atómica `open → full`: devuelve true SOLO para quien llenó el
   * último cupo (evita duplicar el aviso/póster si dos pulsaciones llegan a la
   * vez o tras un reinicio).
   */
  async claimPartyLobbyFull(id: number): Promise<boolean> {
    const resultado = await this.pool.query(
      "UPDATE party_lobbies SET status = 'full' WHERE id = $1 AND status = 'open'",
      [id],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /**
   * Cooldown atómico del «llamar faltantes» (10 min por sala): marca
   * `last_ping_at = NOW()` solo si el cooldown venció; true = ping publicado.
   */
  async claimPartyLobbyPing(id: number, cooldownMs: number): Promise<boolean> {
    const resultado = await this.pool.query(
      `UPDATE party_lobbies SET last_ping_at = NOW()
       WHERE id = $1 AND status = 'open'
         AND (last_ping_at IS NULL OR last_ping_at < NOW() - ($2::bigint * INTERVAL '1 millisecond'))`,
      [id, cooldownMs],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /** `open`/`full` → `closed`|`expired`; true solo si la fila seguía activa. */
  async setPartyLobbyStatus(id: number, status: 'closed' | 'expired'): Promise<boolean> {
    const resultado = await this.pool.query(
      "UPDATE party_lobbies SET status = $2 WHERE id = $1 AND status IN ('open', 'full')",
      [id, status],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /** Transición atómica `open → expired` (barrido de las 2 h). */
  async claimPartyLobbyExpired(id: number): Promise<boolean> {
    const resultado = await this.pool.query(
      "UPDATE party_lobbies SET status = 'expired' WHERE id = $1 AND status = 'open'",
      [id],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /** Guarda la URL del póster de la escuadra (Cloudinary o splash de Riot). */
  async setPartyLobbyPoster(id: number, posterUrl: string): Promise<void> {
    await this.pool.query('UPDATE party_lobbies SET poster_url = $1 WHERE id = $2', [
      posterUrl,
      id,
    ]);
  }

  /** Salas `open` con más de `olderThanMs` de antigüedad (expiración 2 h). */
  async listExpiredOpenPartyLobbies(olderThanMs: number): Promise<PartyLobby[]> {
    const rows = await this.selectRows<PartyLobbyRecord>(
      `SELECT * FROM party_lobbies
       WHERE status = 'open'
         AND created_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')`,
      [olderThanMs],
    );
    return rows.map((row) => this.mapPartyLobby(row));
  }

  // ── Roster de Clash del portal web (clash_rosters) ────────────────────────

  /**
   * Siembra idempotente del roster inicial: solo inserta el registro `open`
   * por defecto si la tabla está vacía (NUNCA pisa un roster existente, ni
   * siquiera uno `confirmed`).
   */
  async ensureClashRosterSeed(): Promise<void> {
    await this.pool.query(
      `INSERT INTO clash_rosters (title, slots, status)
       SELECT 'Clash LIGOLEYEN', $1::jsonb, 'open'
       WHERE NOT EXISTS (SELECT 1 FROM clash_rosters)`,
      [EMPTY_CLASH_SLOTS_JSON],
    );
  }

  /**
   * Roster activo del portal web: el `open` más antiguo si existe; en caso
   * contrario, el más reciente (aunque esté `confirmed`). Null solo si la
   * tabla está vacía (imposible tras `ensureClashRosterSeed`).
   */
  async getClashRoster(): Promise<ClashRoster | null> {
    const open = await this.selectRows<ClashRosterRecord>(
      "SELECT * FROM clash_rosters WHERE status = 'open' ORDER BY id ASC LIMIT 1",
    );
    if (open[0]) return this.mapClashRoster(open[0]);
    const latest = await this.selectRows<ClashRosterRecord>(
      'SELECT * FROM clash_rosters ORDER BY id DESC LIMIT 1',
    );
    return latest[0] ? this.mapClashRoster(latest[0]) : null;
  }

  /** Sustituye el mapa completo de estandartes (los consume `/api/clash/*`). */
  async updateClashRosterSlots(id: number, slots: ClashRosterSlots): Promise<void> {
    await this.pool.query(
      'UPDATE clash_rosters SET slots = $1::jsonb, updated_at = NOW() WHERE id = $2',
      [JSON.stringify(slots), id],
    );
  }

  /**
   * Transición atómica `open → confirmed`: devuelve true SOLO para quien
   * llenó el 5/5 (evita duplicar el póster/anuncio si dos confirmaciones
   * llegan a la vez o tras un reinicio).
   */
  async claimClashRosterConfirmed(id: number): Promise<boolean> {
    const resultado = await this.pool.query(
      "UPDATE clash_rosters SET status = 'confirmed', updated_at = NOW() WHERE id = $1 AND status = 'open'",
      [id],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /** Guarda la URL del póster 5/5 (Cloudinary o splash de Riot). */
  async setClashRosterPoster(id: number, posterUrl: string): Promise<void> {
    await this.pool.query('UPDATE clash_rosters SET poster_url = $1, updated_at = NOW() WHERE id = $2', [
      posterUrl,
      id,
    ]);
  }

  /** Guarda el mensaje del anuncio oficial publicado en #clash-torneos. */
  async setClashRosterMessageId(id: number, messageId: string): Promise<void> {
    await this.pool.query(
      'UPDATE clash_rosters SET discord_message_id = $1, updated_at = NOW() WHERE id = $2',
      [messageId, id],
    );
  }

  /** Reinicia el roster para un nuevo Clash: 5 estandartes libres y `open`. */
  async resetClashRoster(id: number): Promise<void> {
    await this.pool.query(
      `UPDATE clash_rosters
       SET slots = $1::jsonb,
           status = 'open',
           poster_url = NULL,
           discord_message_id = NULL,
           updated_at = NOW()
       WHERE id = $2`,
      [EMPTY_CLASH_SLOTS_JSON, id],
    );
  }

  private mapClashRoster(row: ClashRosterRecord): ClashRoster {
    return {
      id: row.id,
      title: row.title,
      scheduledLabel: row.scheduled_label,
      slots: parseClashSlots(row.slots),
      status: row.status === 'confirmed' ? 'confirmed' : 'open',
      posterUrl: row.poster_url,
      discordMessageId: row.discord_message_id,
      updatedAt: timestamptzToIsoOrNull(row.updated_at) ?? new Date().toISOString(),
    };
  }

  // ── Canales de voz temporales (temp_voice_channels) ──────────────────────

  /** Registra un canal temporal de team con `empty_since = NOW()`. */
  async registerTempVoiceChannel(canal: {
    channelId: string;
    guildId: string;
    parentId: string | null;
    ownerId: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO temp_voice_channels (channel_id, guild_id, parent_id, owner_id, empty_since, created_at)
       VALUES ($1, $2, $3, $4, NOW(), NOW())
       ON CONFLICT (channel_id) DO UPDATE SET
         guild_id = EXCLUDED.guild_id,
         parent_id = EXCLUDED.parent_id,
         owner_id = EXCLUDED.owner_id,
         empty_since = NOW()`,
      [canal.channelId, canal.guildId, canal.parentId, canal.ownerId],
    );
  }

  /** El canal quedó vacío: empieza a contar la inactividad. */
  async markTempVoiceChannelEmpty(channelId: string): Promise<void> {
    await this.pool.query(
      'UPDATE temp_voice_channels SET empty_since = NOW() WHERE channel_id = $1',
      [channelId],
    );
  }

  /** Entró alguien: el contador de inactividad se reinicia. */
  async clearTempVoiceChannelEmptySince(channelId: string): Promise<void> {
    await this.pool.query(
      'UPDATE temp_voice_channels SET empty_since = NULL WHERE channel_id = $1',
      [channelId],
    );
  }

  async deleteTempVoiceChannel(channelId: string): Promise<void> {
    await this.pool.query('DELETE FROM temp_voice_channels WHERE channel_id = $1', [channelId]);
  }

  /** Canales temporales vacíos durante al menos `idleMs` (para el sweeper). */
  async listIdleTempVoiceChannels(idleMs: number): Promise<TempVoiceChannel[]> {
    const rows = await this.selectRows<TempVoiceChannelRecord>(
      `SELECT * FROM temp_voice_channels
       WHERE empty_since IS NOT NULL
         AND empty_since <= NOW() - ($1::bigint * INTERVAL '1 millisecond')`,
      [idleMs],
    );
    return rows.map((row) => ({
      channelId: row.channel_id,
      guildId: row.guild_id,
      parentId: row.parent_id,
      ownerId: row.owner_id,
      emptySince: row.empty_since,
      createdAt: row.created_at,
    }));
  }

  // ── Salas de voz temporales de juegos (game_voice_rooms) ─────────────────

  private mapGameVoiceRoom(row: GameVoiceRoomRecord): GameVoiceRoom {
    return {
      channelId: row.channel_id,
      guildId: row.guild_id,
      ownerId: row.owner_id,
      categoryId: row.category_id,
      announceChannelId: row.announce_channel_id,
      announceMessageId: row.announce_message_id,
      emptySince: row.empty_since,
    };
  }

  /** Registra (o re-registra) una sala temporal Join-to-Create de un juego. */
  async registerGameVoiceRoom(room: {
    channelId: string;
    guildId: string;
    ownerId: string;
    categoryId: string | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO game_voice_rooms (channel_id, guild_id, owner_id, category_id, created_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (channel_id) DO UPDATE SET
         guild_id = EXCLUDED.guild_id,
         owner_id = EXCLUDED.owner_id,
         category_id = EXCLUDED.category_id`,
      [room.channelId, room.guildId, room.ownerId, room.categoryId],
    );
  }

  /** Una sala temporal registrada por channelId (botones persistentes). */
  async getGameVoiceRoom(channelId: string): Promise<GameVoiceRoom | null> {
    const rows = await this.selectRows<GameVoiceRoomRecord>(
      'SELECT * FROM game_voice_rooms WHERE channel_id = $1',
      [channelId],
    );
    return rows[0] ? this.mapGameVoiceRoom(rows[0]) : null;
  }

  /** Guarda el anuncio publicado (canal `chat-*` + mensaje con botón). */
  async setGameVoiceRoomAnnouncement(
    channelId: string,
    announceChannelId: string,
    announceMessageId: string,
  ): Promise<void> {
    await this.pool.query(
      'UPDATE game_voice_rooms SET announce_channel_id = $2, announce_message_id = $3 WHERE channel_id = $1',
      [channelId, announceChannelId, announceMessageId],
    );
  }

  /** La sala quedó vacía: empieza a contar la inactividad (30 s). */
  async markGameVoiceRoomEmpty(channelId: string): Promise<void> {
    await this.pool.query(
      'UPDATE game_voice_rooms SET empty_since = NOW() WHERE channel_id = $1',
      [channelId],
    );
  }

  /** Entró alguien: el contador de inactividad se reinicia. */
  async clearGameVoiceRoomEmpty(channelId: string): Promise<void> {
    await this.pool.query(
      'UPDATE game_voice_rooms SET empty_since = NULL WHERE channel_id = $1',
      [channelId],
    );
  }

  async deleteGameVoiceRoom(channelId: string): Promise<void> {
    await this.pool.query('DELETE FROM game_voice_rooms WHERE channel_id = $1', [channelId]);
  }

  /** Todas las salas temporales de juegos registradas (recarga tras reinicio). */
  async listGameVoiceRooms(): Promise<GameVoiceRoom[]> {
    const rows = await this.selectRows<GameVoiceRoomRecord>(
      `SELECT channel_id, guild_id, owner_id, category_id,
              announce_channel_id, announce_message_id, empty_since
       FROM game_voice_rooms`,
    );
    return rows.map((row) => this.mapGameVoiceRoom(row));
  }

  // ── Scheduler persistente (scheduled_jobs) ───────────────────────────────

  /**
   * Siembra los jobs por defecto de forma idempotente: inserta solo los que no
   * existen (ON CONFLICT DO NOTHING), de modo que los overrides hechos en la BD
   * (p. ej. channel_id) sobreviven a reinicios de Render sin ser pisados.
   */
  async ensureDefaultScheduledJobs(jobs: readonly DefaultScheduledJob[]): Promise<void> {
    const now = new Date().toISOString();
    for (const job of jobs) {
      await this.pool.query(
        `INSERT INTO scheduled_jobs
           (job_key, job_type, name, channel_id, schedule_kind, day_of_week, hour, minute, interval_minutes, enabled, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10)
         ON CONFLICT (job_key) DO NOTHING`,
        [
          job.jobKey,
          job.jobType,
          job.name,
          job.channelId,
          job.scheduleKind,
          job.dayOfWeek,
          job.hour,
          job.minute,
          job.intervalMinutes,
          now,
        ],
      );
    }
  }

  async listScheduledJobs(): Promise<ScheduledJob[]> {
    const rows = await this.selectRows<ScheduledJobRecord>(
      'SELECT * FROM scheduled_jobs ORDER BY job_key ASC',
    );
    return rows.map((row) => this.mapScheduledJob(row));
  }

  async getScheduledJob(jobKey: string): Promise<ScheduledJob | null> {
    const rows = await this.selectRows<ScheduledJobRecord>(
      'SELECT * FROM scheduled_jobs WHERE job_key = $1',
      [jobKey],
    );
    return rows[0] ? this.mapScheduledJob(rows[0]) : null;
  }

  async setScheduledJobEnabled(jobKey: string, enabled: boolean): Promise<boolean> {
    const resultado = await this.pool.query(
      'UPDATE scheduled_jobs SET enabled = $1, updated_at = $2 WHERE job_key = $3',
      [enabled ? 1 : 0, new Date().toISOString(), jobKey],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /** Marca la última ejecución (deduplicación tras reinicios: vive en la BD). */
  async markScheduledJobRun(jobKey: string, atIso: string): Promise<void> {
    await this.pool.query(
      'UPDATE scheduled_jobs SET last_run_at = $1, updated_at = $1 WHERE job_key = $2',
      [atIso, jobKey],
    );
  }

  /** Borra un job por completo (lo usa la acción 🗑️ Eliminar de /eventos). */
  async deleteScheduledJob(jobKey: string): Promise<boolean> {
    const resultado = await this.pool.query('DELETE FROM scheduled_jobs WHERE job_key = $1', [
      jobKey,
    ]);
    return (resultado.rowCount ?? 0) > 0;
  }

  /** Actualiza canal y horario de un job (modal ✏️ Editar de /eventos). */
  async updateScheduledJob(
    jobKey: string,
    updates: {
      channelId: string;
      scheduleKind: ScheduledJobSchedule;
      dayOfWeek: number | null;
      hour: number;
      minute: number;
      intervalMinutes: number | null;
    },
  ): Promise<boolean> {
    const resultado = await this.pool.query(
      `UPDATE scheduled_jobs
       SET channel_id = $1, schedule_kind = $2, day_of_week = $3, hour = $4, minute = $5,
           interval_minutes = $6, updated_at = $7
       WHERE job_key = $8`,
      [
        updates.channelId,
        updates.scheduleKind,
        updates.dayOfWeek,
        updates.hour,
        updates.minute,
        updates.intervalMinutes,
        new Date().toISOString(),
        jobKey,
      ],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  // ── Clash (clash_events + clash_signups) ─────────────────────────────────

  async createClashEvent(event: {
    title: string;
    description: string | null;
    channelId: string;
    startsAt: string;
    createdBy: string;
    bannerUrl?: string | null;
    bannerPublicId?: string | null;
  }): Promise<number> {
    const rows = await this.selectRows<IdRecord>(
      `INSERT INTO clash_events (title, description, channel_id, starts_at, created_by, banner_url, banner_public_id, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'abierto', $8)
       RETURNING id`,
      [
        event.title,
        event.description,
        event.channelId,
        event.startsAt,
        event.createdBy,
        event.bannerUrl ?? null,
        event.bannerPublicId ?? null,
        new Date().toISOString(),
      ],
    );
    return firstReturningId(rows);
  }

  async setClashEventMessageId(eventId: number, messageId: string): Promise<void> {
    await this.pool.query('UPDATE clash_events SET message_id = $1 WHERE id = $2', [
      messageId,
      eventId,
    ]);
  }

  /** Guarda (o limpia) el id del evento nativo de Discord del aviso de Clash. */
  async setClashEventDiscordEventId(
    eventId: number,
    discordEventId: string | null,
  ): Promise<void> {
    await this.pool.query(
      'UPDATE clash_events SET discord_event_id = $1 WHERE id = $2',
      [discordEventId, eventId],
    );
  }

  async getClashEvent(id: number): Promise<ClashEvent | null> {
    const rows = await this.selectRows<ClashEventRecord>(
      'SELECT * FROM clash_events WHERE id = $1',
      [id],
    );
    return rows[0] ? this.mapClashEvent(rows[0]) : null;
  }

  /** Eventos abiertos (aún no cerrados), del más próximo al más lejano. */
  async listOpenClashEvents(): Promise<ClashEvent[]> {
    const rows = await this.selectRows<ClashEventRecord>(
      "SELECT * FROM clash_events WHERE status = 'abierto' ORDER BY starts_at ASC",
    );
    return rows.map((row) => this.mapClashEvent(row));
  }

  async closeClashEvent(id: number): Promise<void> {
    await this.pool.query("UPDATE clash_events SET status = 'cerrado' WHERE id = $1", [id]);
  }

  /**
   * Elimina por completo un aviso de Clash (`clash_signups` se borra en
   * cascada). Devuelve false si no existía.
   */
  async deleteClashEvent(id: number): Promise<boolean> {
    const resultado = await this.pool.query('DELETE FROM clash_events WHERE id = $1', [id]);
    return (resultado.rowCount ?? 0) > 0;
  }

  async markClashReminder(eventId: number, level: '24h' | '1h'): Promise<void> {
    const column = level === '24h' ? 'reminder_24h_sent' : 'reminder_1h_sent';
    await this.pool.query(`UPDATE clash_events SET ${column} = 1 WHERE id = $1`, [eventId]);
  }

  async upsertClashSignup(
    eventId: number,
    discordId: string,
    role: ClashSignupRole,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO clash_signups (event_id, discord_id, role, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id, discord_id) DO UPDATE SET role = EXCLUDED.role`,
      [eventId, discordId, role, new Date().toISOString()],
    );
  }

  async removeClashSignup(eventId: number, discordId: string): Promise<void> {
    await this.pool.query('DELETE FROM clash_signups WHERE event_id = $1 AND discord_id = $2', [
      eventId,
      discordId,
    ]);
  }

  async listClashSignups(eventId: number): Promise<ClashSignup[]> {
    const rows = await this.selectRows<ClashSignupRecord>(
      'SELECT * FROM clash_signups WHERE event_id = $1 ORDER BY created_at ASC',
      [eventId],
    );
    return rows.map((row) => ({
      eventId: row.event_id,
      discordId: row.discord_id,
      role: row.role,
    }));
  }

  // ── Eventos personalizados (custom_events) ────────────────────────────────

  async createCustomEvent(event: {
    guildId: string;
    channelId: string;
    title: string;
    description: string | null;
    startsAt: string;
    createdBy: string;
    bannerUrl?: string | null;
    bannerPublicId?: string | null;
  }): Promise<number> {
    const rows = await this.selectRows<IdRecord>(
      `INSERT INTO custom_events (guild_id, channel_id, title, description, starts_at, created_by, banner_url, banner_public_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'scheduled')
       RETURNING id`,
      [
        event.guildId,
        event.channelId,
        event.title,
        event.description,
        event.startsAt,
        event.createdBy,
        event.bannerUrl ?? null,
        event.bannerPublicId ?? null,
      ],
    );
    return firstReturningId(rows);
  }

  async setCustomEventMessageId(eventId: number, messageId: string): Promise<void> {
    await this.pool.query('UPDATE custom_events SET message_id = $1 WHERE id = $2', [
      messageId,
      eventId,
    ]);
  }

  /** Guarda (o limpia) el id del evento nativo de Discord del evento personalizado. */
  async setCustomEventDiscordEventId(
    eventId: number,
    discordEventId: string | null,
  ): Promise<void> {
    await this.pool.query(
      'UPDATE custom_events SET discord_event_id = $1 WHERE id = $2',
      [discordEventId, eventId],
    );
  }

  async getCustomEvent(id: number): Promise<CustomEvent | null> {
    const rows = await this.selectRows<CustomEventRecord>(
      'SELECT * FROM custom_events WHERE id = $1',
      [id],
    );
    return rows[0] ? this.mapCustomEvent(rows[0]) : null;
  }

  /** Todos los eventos personalizados (panel /eventos), del inicio más próximo. */
  async listCustomEvents(): Promise<CustomEvent[]> {
    const rows = await this.selectRows<CustomEventRecord>(
      'SELECT * FROM custom_events ORDER BY starts_at ASC',
    );
    return rows.map((row) => this.mapCustomEvent(row));
  }

  /** Eventos pendientes para el scheduler de recordatorios (`status = 'scheduled'`). */
  async listPendingCustomEvents(): Promise<CustomEvent[]> {
    const rows = await this.selectRows<CustomEventRecord>(
      "SELECT * FROM custom_events WHERE status = 'scheduled' ORDER BY starts_at ASC",
    );
    return rows.map((row) => this.mapCustomEvent(row));
  }

  /**
   * Marca atómicamente el aviso «1 hora antes»: devuelve false si
   * `reminded_1h_at` ya estaba marcado (o el evento dejó de estar
   * 'scheduled'). Marcar antes de enviar evita duplicados tras reinicios o
   * ticks concurrentes.
   */
  async claimCustomEventReminder1h(eventId: number): Promise<boolean> {
    const resultado = await this.pool.query(
      `UPDATE custom_events SET reminded_1h_at = NOW()
       WHERE id = $1 AND reminded_1h_at IS NULL AND status = 'scheduled'`,
      [eventId],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /**
   * Marca atómicamente el inicio: fija `started_announced_at = NOW()` y pasa
   * `status = 'started'` en la misma consulta (solo si aún no se había
   * anunciado y sigue 'scheduled'). Devuelve false si otro tick lo ganó.
   */
  async claimCustomEventStarted(eventId: number): Promise<boolean> {
    const resultado = await this.pool.query(
      `UPDATE custom_events SET started_announced_at = NOW(), status = 'started'
       WHERE id = $1 AND started_announced_at IS NULL AND status = 'scheduled'`,
      [eventId],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /**
   * Asistencia (JSONB atómico): 'going'/'maybe' agregan al usuario a su lista
   * y lo quitan de la contraria; 'remove' (❌ Paso) lo quita de ambas.
   */
  async setCustomEventRsvp(
    eventId: number,
    discordId: string,
    rsvp: CustomEventRsvp,
  ): Promise<void> {
    if (rsvp === 'remove') {
      await this.pool.query(
        `UPDATE custom_events
         SET going_ids = COALESCE((SELECT jsonb_agg(g.value) FROM jsonb_array_elements_text(going_ids) AS g(value) WHERE g.value <> $2), '[]'::jsonb),
             maybe_ids = COALESCE((SELECT jsonb_agg(m.value) FROM jsonb_array_elements_text(maybe_ids) AS m(value) WHERE m.value <> $2), '[]'::jsonb)
         WHERE id = $1`,
        [eventId, discordId],
      );
      return;
    }
    // `column`/`other` son nombres fijos ('going_ids' | 'maybe_ids'), no input.
    const column = rsvp === 'going' ? 'going_ids' : 'maybe_ids';
    const other = rsvp === 'going' ? 'maybe_ids' : 'going_ids';
    await this.pool.query(
      `UPDATE custom_events
       SET ${column} = COALESCE((SELECT jsonb_agg(DISTINCT e.value) FROM jsonb_array_elements_text(${column} || $3::jsonb) AS e(value)), '[]'::jsonb),
           ${other} = COALESCE((SELECT jsonb_agg(o.value) FROM jsonb_array_elements_text(${other}) AS o(value) WHERE o.value <> $2), '[]'::jsonb)
       WHERE id = $1`,
      [eventId, discordId, JSON.stringify([discordId])],
    );
  }

  /** Elimina por completo un evento personalizado. Devuelve false si no existía. */
  async deleteCustomEvent(id: number): Promise<boolean> {
    const resultado = await this.pool.query('DELETE FROM custom_events WHERE id = $1', [id]);
    return (resultado.rowCount ?? 0) > 0;
  }

  // ── Caché de banners IA (event_banners: solo URLs, nunca binarios) ────────

  /** URL/public_id de un banner ya subido (clave = SHA-256 del contenido). */
  async getEventBannerByHash(
    bannerHash: string,
  ): Promise<{ secureUrl: string; publicId: string } | null> {
    const rows = await this.selectRows<{ secure_url: string; public_id: string }>(
      'SELECT secure_url, public_id FROM event_banners WHERE banner_hash = $1',
      [bannerHash],
    );
    const row = rows[0];
    return row ? { secureUrl: row.secure_url, publicId: row.public_id } : null;
  }

  /**
   * URLs de varios banners en una sola consulta (muro de noticias y
   * leaderboard del portal web): hash → `secure_url`.
   */
  async listEventBannersByHashes(hashes: readonly string[]): Promise<Map<string, string>> {
    const resultado = new Map<string, string>();
    if (hashes.length === 0) return resultado;
    const rows = await this.selectRows<{ banner_hash: string; secure_url: string }>(
      'SELECT banner_hash, secure_url FROM event_banners WHERE banner_hash = ANY($1)',
      [[...hashes]],
    );
    for (const row of rows) resultado.set(row.banner_hash, row.secure_url);
    return resultado;
  }

  /** Registra la URL de un banner (idempotente por `banner_hash`). */
  async saveEventBanner(entry: {
    bannerHash: string;
    secureUrl: string;
    publicId: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO event_banners (banner_hash, secure_url, public_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (banner_hash) DO NOTHING`,
      [entry.bannerHash, entry.secureUrl, entry.publicId],
    );
  }

  /** Invalida la caché de un banner dado su public_id (limpieza al borrar). */
  async deleteEventBannerByPublicId(publicId: string): Promise<void> {
    await this.pool.query('DELETE FROM event_banners WHERE public_id = $1', [publicId]);
  }

  // ── Cooldown de los roast de IA (ai_roast_logs) ───────────────────────────

  /**
   * True si existe algún registro de roast para `discordId` en los últimos
   * `withinMs` (default 1 hora): el cooldown estricto por persona que el
   * roastService comprueba ANTES de generar/publicar cualquier comentario.
   */
  async hasRecentRoast(discordId: string, withinMs: number = ROAST_COOLDOWN_MS): Promise<boolean> {
    const rows = await this.selectRows<{ any_roast: boolean }>(
      `SELECT COUNT(*) > 0 AS any_roast FROM ai_roast_logs
       WHERE discord_id = $1 AND created_at > NOW() - ($2::bigint * INTERVAL '1 millisecond')`,
      [discordId, withinMs],
    );
    return rows[0]?.any_roast === true;
  }

  /** True si esta partida (`match_id`) ya fue comentada antes (dedup por partida). */
  async hasMatchIdRoasted(matchId: string): Promise<boolean> {
    const rows = await this.selectRows<{ any_roast: boolean }>(
      'SELECT COUNT(*) > 0 AS any_roast FROM ai_roast_logs WHERE match_id = $1',
      [matchId],
    );
    return rows[0]?.any_roast === true;
  }

  /** Registra un comentario publicado (solo se llama tras un envío exitoso). */
  async recordRoast(entry: {
    discordId: string;
    triggerType: string;
    championName?: string | null;
    matchId?: string | null;
    /** Copy publicado (muro de posts del portal web); null si no hay texto. */
    content?: string | null;
    /** Hilo del foro de galería en que se publicó; null = solo canal/fallback. */
    forumThreadId?: string | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO ai_roast_logs
         (discord_id, trigger_type, champion_name, match_id, content, forum_thread_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        entry.discordId,
        entry.triggerType,
        entry.championName ?? null,
        entry.matchId ?? null,
        entry.content ?? null,
        entry.forumThreadId ?? null,
      ],
    );
  }

  /**
   * Últimos `limit` comentarios publicados (muro de noticias del portal web),
   * del más reciente al más antiguo.
   */
  async listRecentRoasts(limit: number): Promise<RoastLogRecord[]> {
    const rows = await this.selectRows<{
      id: number;
      discord_id: string;
      trigger_type: string;
      champion_name: string | null;
      match_id: string | null;
      content: string | null;
      created_at: Date | string;
      forum_thread_id: string | null;
    }>(
      `SELECT id, discord_id, trigger_type, champion_name, match_id, content, created_at,
              forum_thread_id
       FROM ai_roast_logs
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => this.mapRoastLog(row));
  }

  /**
   * Último comentario por usuario (`DISTINCT ON`): lo consume el leaderboard
   * del portal web para mostrar la alerta más reciente de cada jugador.
   */
  async listLatestRoastsPerUser(): Promise<RoastLogRecord[]> {
    const rows = await this.selectRows<{
      id: number;
      discord_id: string;
      trigger_type: string;
      champion_name: string | null;
      match_id: string | null;
      content: string | null;
      created_at: Date | string;
      forum_thread_id: string | null;
    }>(
      `SELECT DISTINCT ON (discord_id)
         id, discord_id, trigger_type, champion_name, match_id, content, created_at,
         forum_thread_id
       FROM ai_roast_logs
       ORDER BY discord_id, created_at DESC, id DESC`,
    );
    return rows.map((row) => this.mapRoastLog(row));
  }

  private mapRoastLog(row: {
    id: number;
    discord_id: string;
    trigger_type: string;
    champion_name: string | null;
    match_id: string | null;
    content: string | null;
    created_at: Date | string;
    forum_thread_id: string | null;
  }): RoastLogRecord {
    return {
      id: row.id,
      discordId: row.discord_id,
      triggerType: row.trigger_type,
      championName: row.champion_name,
      matchId: row.match_id,
      content: row.content ?? null,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      forumThreadId: row.forum_thread_id ?? null,
    };
  }

  // ── Backfill único del foro de galería (/migrar-galeria) ─────────────────

  /**
   * Registros históricos de `ai_roast_logs` SIN `forum_thread_id`, en orden
   * cronológico (los más antiguos primero), cruzados con `linked_users` para
   * obtener el nombre visible (`GameName#TAG`) sin menciones crudas.
   */
  async listRoastsForForumBackfill(limit: number): Promise<RoastBackfillRow[]> {
    const rows = await this.selectRows<{
      id: number;
      discord_id: string;
      trigger_type: string;
      champion_name: string | null;
      match_id: string | null;
      content: string | null;
      created_at: Date | string;
      display_name: string | null;
    }>(
      `SELECT r.id, r.discord_id, r.trigger_type, r.champion_name, r.match_id,
              r.content, r.created_at,
              COALESCE(u.game_name || '#' || u.tag_line, 'Jugador') AS display_name
       FROM ai_roast_logs r
       LEFT JOIN linked_users u ON u.discord_id = r.discord_id
       WHERE r.forum_thread_id IS NULL
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      id: row.id,
      discordId: row.discord_id,
      triggerType: row.trigger_type,
      championName: row.champion_name,
      matchId: row.match_id,
      content: row.content,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      displayName: row.display_name ?? 'Jugador',
    }));
  }

  /** Guarda el `forum_thread_id` del hilo creado tras una migración exitosa. */
  async setRoastForumThreadId(roastId: number, forumThreadId: string): Promise<void> {
    await this.pool.query(
      'UPDATE ai_roast_logs SET forum_thread_id = $1 WHERE id = $2',
      [forumThreadId, roastId],
    );
  }

  /** Total de registros históricos pendientes de migrar al foro. */
  async countRoastsWithoutForumThread(): Promise<number> {
    const rows = await this.selectRows<{ total: number }>(
      'SELECT COUNT(*)::int AS total FROM ai_roast_logs WHERE forum_thread_id IS NULL',
    );
    return Number(rows[0]?.total ?? 0);
  }

  // ── Anti-spam y digest de alertas LOLSITO ────────────────────────────────

  /** Guarda la preferencia de alertas de un usuario (`/alertas`). */
  async setLinkedUserAlertMode(discordId: string, mode: UserAlertMode): Promise<void> {
    await this.pool.query('UPDATE linked_users SET alert_mode = $1 WHERE discord_id = $2', [
      mode,
      discordId,
    ]);
  }

  /**
   * Alertas COMPROMETIDAS de un usuario en las últimas `withinMs`: las ya
   * publicadas (`ai_roast_logs`) + las pendientes de digest aún sin publicar
   * (`pending_digest_events`). Lo consume el cupo por 24 h del anti-spam.
   */
  async countUserAlertsCommittedSince(discordId: string, withinMs: number): Promise<number> {
    const rows = await this.selectRows<{ total: number }>(
      `SELECT
         (SELECT COUNT(*) FROM ai_roast_logs
           WHERE discord_id = $1
             AND created_at > NOW() - ($2::bigint * INTERVAL '1 millisecond'))
         +
         (SELECT COUNT(*) FROM pending_digest_events
           WHERE discord_id = $1
             AND published_at IS NULL
             AND created_at > NOW() - ($2::bigint * INTERVAL '1 millisecond'))
       AS total`,
      [discordId, withinMs],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * Alertas publicadas en `ai_roast_logs` dentro de la ventana; `discordId =
   * null` cuenta TODOS los usuarios (límite global del canal de reportes).
   */
  async countPublishedAlertsSince(
    discordId: string | null,
    withinMs: number,
  ): Promise<number> {
    const rows = await this.selectRows<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM ai_roast_logs
        WHERE ($1::text IS NULL OR discord_id = $1)
          AND created_at > NOW() - ($2::bigint * INTERVAL '1 millisecond')`,
      [discordId, withinMs],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * True si existe una alerta reciente para `(discordId, triggerType)` dentro
   * de `withinMs`, publicada O pendiente de digest: cooldown por
   * persona+trigger del anti-spam (default 8 h).
   */
  async hasRecentAlertForTrigger(
    discordId: string,
    triggerType: string,
    withinMs: number,
  ): Promise<boolean> {
    const rows = await this.selectRows<{ recent: boolean }>(
      `SELECT
         EXISTS(
           SELECT 1 FROM ai_roast_logs
            WHERE discord_id = $1 AND trigger_type = $2
              AND created_at > NOW() - ($3::bigint * INTERVAL '1 millisecond')
         )
         OR
         EXISTS(
           SELECT 1 FROM pending_digest_events
            WHERE discord_id = $1 AND trigger_type = $2
              AND created_at > NOW() - ($3::bigint * INTERVAL '1 millisecond')
         )
       AS recent`,
      [discordId, triggerType, withinMs],
    );
    return rows[0]?.recent === true;
  }

  /**
   * Miembros vinculados DISTINTOS con actividad de partida en la ventana
   * (`match_reports.played_at > sinceMs`, epoch ms): lo usa el filtro
   * anti-spotlight (≤1 activo ⇒ las alertas menores van a digest).
   */
  async countActiveLinkedUsersSince(sinceMs: number): Promise<number> {
    const rows = await this.selectRows<{ active: number }>(
      `SELECT COUNT(DISTINCT discord_id)::int AS active
        FROM match_reports
       WHERE played_at IS NOT NULL AND played_at > $1`,
      [sinceMs],
    );
    return Number(rows[0]?.active ?? 0);
  }

  /** Encola un evento de alerta pendiente de digest (anti-spotlight/nocturno). */
  async insertPendingDigestEvent(entry: {
    discordId: string;
    triggerType: string;
    championName?: string | null;
    matchId?: string | null;
    content: string;
    displayName: string;
    /** Estadísticas compactas (KDA/cola/racha); null si no aplican. */
    statsText?: string | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO pending_digest_events
         (discord_id, trigger_type, champion_name, match_id, content, display_name, stats_text)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entry.discordId,
        entry.triggerType,
        entry.championName ?? null,
        entry.matchId ?? null,
        entry.content,
        entry.displayName,
        entry.statsText ?? null,
      ],
    );
  }

  /** Eventos pendientes de digest (sin publicar), del más antiguo al más nuevo. */
  async listPendingDigestEvents(limit: number): Promise<PendingDigestEvent[]> {
    const rows = await this.selectRows<PendingDigestEventRecord>(
      `SELECT * FROM pending_digest_events
        WHERE published_at IS NULL
        ORDER BY created_at ASC, id ASC
        LIMIT $1`,
      [limit],
    );
    return rows.map((row) => this.mapPendingDigestEvent(row));
  }

  /** Total de eventos pendientes de digest (sin publicar). */
  async countPendingDigestEvents(): Promise<number> {
    const rows = await this.selectRows<{ total: number }>(
      'SELECT COUNT(*)::int AS total FROM pending_digest_events WHERE published_at IS NULL',
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** Usuarios DISTINTOS con eventos pendientes de digest (disparo ≥2 → digest). */
  async countPendingDigestDistinctUsers(): Promise<number> {
    const rows = await this.selectRows<{ total: number }>(
      `SELECT COUNT(DISTINCT discord_id)::int AS total
        FROM pending_digest_events WHERE published_at IS NULL`,
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** Marca como publicados los eventos incluidos en el digest recién enviado. */
  async markDigestEventsPublished(ids: readonly number[]): Promise<void> {
    if (ids.length === 0) return;
    await this.pool.query(
      `UPDATE pending_digest_events SET published_at = NOW()
        WHERE id = ANY($1::int[]) AND published_at IS NULL`,
      [ids as number[]],
    );
  }

  /**
   * Borra los eventos pendientes NO publicados de un usuario (lo usa `/alertas
   * modo:off`: quien apaga sus alertas no debe aparecer en próximos digests).
   */
  async deletePendingDigestEventsByUser(discordId: string): Promise<number> {
    const resultado = await this.pool.query(
      'DELETE FROM pending_digest_events WHERE discord_id = $1 AND published_at IS NULL',
      [discordId],
    );
    return resultado.rowCount ?? 0;
  }

  private mapPendingDigestEvent(row: PendingDigestEventRecord): PendingDigestEvent {
    return {
      id: row.id,
      discordId: row.discord_id,
      triggerType: row.trigger_type,
      championName: row.champion_name,
      matchId: row.match_id,
      content: row.content,
      displayName: row.display_name,
      statsText: row.stats_text ?? null,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      publishedAt:
        row.published_at instanceof Date
          ? row.published_at.toISOString()
          : row.published_at ?? null,
    };
  }

  /**
   * Cuántos eventos personalizados (distinto de `excludeEventId`) referencian
   * el mismo `banner_public_id`: permite saber si el asset de Cloudinary aún
   * está «cacheado» (en uso) antes de borrarlo.
   */
  async countCustomEventsUsingBanner(
    publicId: string,
    excludeEventId: number,
  ): Promise<number> {
    const rows = await this.selectRows<{ total: number }>(
      'SELECT COUNT(*)::int AS total FROM custom_events WHERE banner_public_id = $1 AND id <> $2',
      [publicId, excludeEventId],
    );
    return rows[0]?.total ?? 0;
  }

  // ── Reporte semanal ──────────────────────────────────────────────────────

  /** Partidas con resultado desde `sinceMs` (excluye baseline e ignoradas). */
  async listWeeklyMatchRows(sinceMs: number): Promise<WeeklyMatchRow[]> {
    const rows = await this.selectRows<{
      discord_id: string;
      win: number | null;
      played_at: number | null;
      payload_json: string | null;
    }>(
      `SELECT discord_id, win, played_at, payload_json
       FROM match_reports
       WHERE played_at >= $1 AND status IN ('pending', 'sent')`,
      [sinceMs],
    );
    return rows.map((row) => ({
      discordId: row.discord_id,
      win: row.win === null ? null : row.win === 1,
      playedAt: row.played_at,
      payloadJson: row.payload_json,
    }));
  }

  async listRankStates(queueType: string): Promise<RankSnapshot[]> {
    const rows = await this.selectRows<RankStateRecord>(
      'SELECT * FROM rank_state WHERE queue_type = $1',
      [queueType],
    );
    return rows.map((row) => this.mapRankState(row));
  }

  // ── Mappers ──────────────────────────────────────────────────────────────

  private mapLinkedUser(row: LinkedUserRecord): LinkedUser | null {
    // Las filas solo-VALORANT (datos de LoL NULL) no son un `LinkedUser`: se
    // excluyen (null) para que los consumidores de LoL las ignoren.
    if (row.puuid === null || row.game_name === null || row.tag_line === null) return null;
    return {
      ...this.mapLinkedAccount(row),
      discordId: row.discord_id,
      puuid: row.puuid,
      gameName: row.game_name,
      tagLine: row.tag_line,
    };
  }

  /** Fila cruda → `LinkedAccount` (vista de BD: campos de LoL que pueden ser NULL). */
  private mapLinkedAccount(row: LinkedUserRecord): LinkedAccount {
    return {
      discordId: row.discord_id,
      puuid: row.puuid ?? null,
      gameName: row.game_name ?? null,
      tagLine: row.tag_line ?? null,
      historyInitialized: row.history_initialized === 1,
      linkedAt: row.linked_at,
      linkedByDiscordId: row.linked_by_discord_id,
      linkDmNotifiedAt:
        row.link_dm_notified_at instanceof Date
          ? row.link_dm_notified_at.toISOString()
          : row.link_dm_notified_at ?? null,
      alertMode:
        row.alert_mode === 'quiet' || row.alert_mode === 'off' ? row.alert_mode : 'normal',
      valorantRiotId: row.valorant_riot_id ?? null,
      valorantPuuid: row.valorant_puuid ?? null,
      valorantEnabled: row.valorant_enabled === true,
      lolSecondaryPuuid: row.lol_secondary_puuid ?? null,
      lolSecondaryGameName: row.lol_secondary_game_name ?? null,
      lolSecondaryTagLine: row.lol_secondary_tag_line ?? null,
      profileBio: row.profile_bio ?? null,
    };
  }

  private mapRankState(row: RankStateRecord): RankSnapshot {
    return {
      puuid: row.puuid,
      queueType: row.queue_type as RankSnapshot['queueType'],
      tier: row.tier,
      division: row.division,
      leaguePoints: row.league_points,
      wins: row.wins,
      losses: row.losses,
    };
  }

  private mapMatchReport(row: MatchReportRecord): MatchReportRow {
    return {
      matchId: row.match_id,
      puuid: row.puuid,
      discordId: row.discord_id,
      queueId: row.queue_id,
      championId: row.champion_id,
      win: row.win === null ? null : row.win === 1,
      playedAt: row.played_at,
      status: row.status,
      payloadJson: row.payload_json,
      createdAt: row.created_at,
      sentAt: row.sent_at,
      attempts: row.attempts,
      lastError: row.last_error,
    };
  }

  private mapScheduledJob(row: ScheduledJobRecord): ScheduledJob {
    return {
      jobKey: row.job_key,
      jobType: row.job_type,
      name: row.name,
      channelId: row.channel_id,
      scheduleKind: row.schedule_kind,
      dayOfWeek: row.day_of_week,
      hour: row.hour,
      minute: row.minute,
      intervalMinutes: row.interval_minutes,
      enabled: row.enabled === 1,
      lastRunAt: row.last_run_at,
    };
  }

  private mapClashEvent(row: ClashEventRecord): ClashEvent {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      channelId: row.channel_id,
      messageId: row.message_id,
      startsAt: row.starts_at,
      createdBy: row.created_by,
      status: row.status,
      reminder24hSent: row.reminder_24h_sent === 1,
      reminder1hSent: row.reminder_1h_sent === 1,
      createdAt: row.created_at,
      discordEventId: row.discord_event_id,
      bannerUrl: row.banner_url ?? null,
      bannerPublicId: row.banner_public_id ?? null,
    };
  }

  private mapLiveScoutAlert(row: LiveScoutAlertRecord): LiveScoutAlert {
    return {
      guildId: row.guild_id,
      gameId: row.game_id,
      channelId: row.channel_id,
      messageId: row.message_id,
      membersHash: row.members_hash,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      endedAt: row.ended_at instanceof Date ? row.ended_at.toISOString() : row.ended_at ?? null,
    };
  }

  private mapStackRoom(row: StackRoomRecord): StackRoom {
    return {
      channelId: row.channel_id,
      guildId: row.guild_id,
      leaderId: row.leader_id,
      mode: row.mode as StackRoom['mode'],
      lookingForPlayers: row.looking_for_players === 1,
      maxSlots: row.max_slots,
      status: row.status === 'closed' ? 'closed' : 'open',
      emptySince:
        row.empty_since instanceof Date ? row.empty_since.toISOString() : row.empty_since ?? null,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      announcementChannelId: row.announcement_channel_id,
      announcementMessageId: row.announcement_message_id,
    };
  }

  private mapPartyLobby(row: PartyLobbyRecord): PartyLobby {
    return {
      id: row.id,
      messageId: row.message_id,
      channelId: row.channel_id,
      creatorId: row.creator_id,
      mode: row.mode as PartyLobby['mode'],
      targetSize: row.target_size,
      note: row.note,
      slots: parsePartySlots(row.slots),
      status: PARTY_LOBBY_STATUSES.includes(row.status)
        ? (row.status as PartyLobby['status'])
        : 'open',
      lastPingAt: timestamptzToIsoOrNull(row.last_ping_at),
      posterUrl: row.poster_url,
      createdAt: timestamptzToIsoOrNull(row.created_at) ?? '',
    };
  }

  private mapCustomEvent(row: CustomEventRecord): CustomEvent {
    return {
      id: row.id,
      guildId: row.guild_id,
      channelId: row.channel_id,
      messageId: row.message_id,
      discordEventId: row.discord_event_id,
      title: row.title,
      description: row.description,
      startsAt:
        row.starts_at instanceof Date ? row.starts_at.toISOString() : String(row.starts_at),
      createdBy: row.created_by,
      goingIds: jsonbToStringArray(row.going_ids),
      maybeIds: jsonbToStringArray(row.maybe_ids),
      reminded1hAt: timestamptzToIsoOrNull(row.reminded_1h_at),
      startedAnnouncedAt: timestamptzToIsoOrNull(row.started_announced_at),
      status: row.status === 'started' ? 'started' : 'scheduled',
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      bannerUrl: row.banner_url ?? null,
      bannerPublicId: row.banner_public_id ?? null,
    };
  }

  // ── Reportes de VALORANT ───────────────────────────────────────────────────

  /**
   * Cuenta de VALORANT efectiva de un miembro: Riot ID (`valorant_riot_id` o
   * `game_name#tag_line`) y PUID efectivo (`valorant_puuid` o el PUID de LoL).
   * null si no está vinculado o no tiene ningún PUID utilizable.
   */
  async getValorantAccountByDiscordId(discordId: string): Promise<{ puuid: string; riotId: string } | null> {
    const rows = await this.selectRows<{
      puuid: string | null;
      game_name: string | null;
      tag_line: string | null;
      valorant_riot_id: string | null;
      valorant_puuid: string | null;
    }>(
      `SELECT puuid,
              game_name,
              tag_line,
              valorant_riot_id,
              valorant_puuid
       FROM linked_users
       WHERE discord_id = $1`,
      [discordId],
    );
    const row = rows[0];
    if (!row) return null;
    const puuid = row.valorant_puuid ?? row.puuid;
    if (!puuid) return null;
    const riotId =
      row.valorant_riot_id ??
      (row.game_name && row.tag_line ? `${row.game_name}#${row.tag_line}` : '');
    return { puuid, riotId };
  }

  /**
   * Lista de cuentas de VALORANT que puede sondear el poller. Incluye las
   * filas HABILITADAS (`valorant_enabled = TRUE`, marcado por `/vincular` con
   * `juego: valorant` o `juego: ambos`) cuya identidad de VALORANT viene por:
   *
   * - `valorant_riot_id` presente (cuenta de VALORANT propia, vinculada con
   *   `juego: valorant`): tiene PRIORIDAD — se usa y se parsea en `name`/`tag`.
   * - `valorant_riot_id` NULL pero cuenta principal válida (`game_name`,
   *   `tag_line`, `puuid`): fallback `game_name#tag_line` — caso de
   *   `/vincular juego: ambos`, donde la MISMA cuenta principal rige para
   *   ambos juegos (el Riot ID es universal y válido también en VALORANT). El
   *   fallback SOLO se aplica a cuentas habilitadas: las exclusivas de LoL
   *   (`valorant_enabled = FALSE`) no se escanean ni generan 404.
   *
   * Un miembro habilitado que no juegue VALORANT recibe 404 de HenrikDev → el
   * worker lo omite en silencio (DEBUG), sin ERROR ruidoso.
   *
   * El PUID efectivo es `COALESCE(valorant_puuid, puuid)`; las filas sin
   * ningún PUID (vinculación best-effort guardada con la API caída) se
   * incluyen CON PUID vacío `''`: el poller las resuelve por name+TAG en su
   * primer ciclo y hace backfill de `valorant_puuid` (setValorantPuuid) para
   * que dedup y reportes queden consistentes con el jugador vinculado.
   */
  async listValorantAccounts(): Promise<{ discordId: string; puuid: string; riotId: string; gameName: string; tagLine: string }[]> {
    const rows = await this.selectRows<{
      discord_id: string;
      puuid: string | null;
      valorant_riot_id: string | null;
      valorant_puuid: string | null;
      game_name: string | null;
      tag_line: string | null;
    }>(
      `SELECT discord_id, puuid, valorant_riot_id, valorant_puuid, game_name, tag_line
       FROM linked_users
       WHERE valorant_enabled = TRUE
         AND (valorant_riot_id IS NOT NULL
              OR (puuid IS NOT NULL AND game_name IS NOT NULL AND tag_line IS NOT NULL))`,
    );
    return rows.map((row) => {
      // Identidad efectiva con prioridad: `valorant_riot_id` (cuenta de
      // VALORANT) > `game_name#tag_line` (cuenta principal de `juego: ambos`).
      // Nunca se mezcla: si hay `valorant_riot_id`, name/tag salen de él.
      let riotId: string;
      let gameName: string;
      let tagLine: string;
      if (row.valorant_riot_id) {
        riotId = row.valorant_riot_id;
        const separator = riotId.lastIndexOf('#');
        gameName = separator > 0 ? riotId.slice(0, separator) : riotId;
        tagLine = separator > 0 ? riotId.slice(separator + 1) : '';
      } else {
        riotId = row.game_name && row.tag_line ? `${row.game_name}#${row.tag_line}` : '';
        gameName = row.game_name ?? '';
        tagLine = row.tag_line ?? '';
      }
      return {
        discordId: row.discord_id,
        puuid: row.valorant_puuid ?? row.puuid ?? '',
        riotId,
        gameName,
        tagLine,
      };
    });
  }

  /**
   * Backfill del PUID de VALORANT de un miembro: solo escribe si
   * `valorant_puuid` está NULL (nunca pisa un PUID existente). Lo usa el
   * poller cuando la vinculación best-effort (API caída durante `/vincular`)
   * guardó la cuenta sin PUID: lo resuelve por name+TAG y lo persiste para
   * que dedup (`match_id + puuid`) y los reportes queden consistentes.
   */
  async setValorantPuuid(discordId: string, valorantPuuid: string): Promise<void> {
    await this.pool.query(
      'UPDATE linked_users SET valorant_puuid = $1 WHERE discord_id = $2 AND valorant_puuid IS NULL',
      [valorantPuuid, discordId],
    );
  }

  /**
   * Reporte de partida de Valorant por `(match_id, puuid)` — la clave única es
   * POR JUGADOR: varios miembros vinculados en la MISMA partida (premade)
   * tienen cada uno su propia fila (con su agente, K/D/A y ACS), de modo que
   * el poller publica un embed por cada uno y no solo por el primero.
   */
  async getValorantMatchReport(matchId: string, puuid: string): Promise<{
    matchId: string;
    puuid: string;
    discordId: string;
    gameName: string;
    tagLine: string;
    map: string;
    mode: string;
    teamId: number;
    win: boolean;
    kills: number;
    deaths: number;
    assists: number;
    acs: number;
    score: number;
    agent: string;
    playedAt: number;
    status: ValorantMatchReportStatus;
    payloadJson: string | null;
    createdAt: string;
    sentAt: string | null;
    attempts: number;
    lastError: string | null;
  } | null> {
    const rows = await this.selectRows<{
      match_id: string;
      puuid: string;
      discord_id: string;
      game_name: string;
      tag_line: string;
      map_name: string;
      mode: string;
      team_id: number;
      win: number;
      kills: number;
      deaths: number;
      assists: number;
      acs: number;
      score: number;
      agent: string;
      played_at: number;
      status: ValorantMatchReportStatus;
      payload_json: string | null;
      created_at: string;
      sent_at: string | null;
      attempts: number;
      last_error: string | null;
    }>(
      'SELECT * FROM valorant_match_reports WHERE match_id = $1 AND puuid = $2',
      [matchId, puuid],
    );
    return rows[0] ? {
      matchId: rows[0].match_id,
      puuid: rows[0].puuid,
      discordId: rows[0].discord_id,
      gameName: rows[0].game_name,
      tagLine: rows[0].tag_line,
      map: rows[0].map_name,
      mode: rows[0].mode,
      teamId: rows[0].team_id,
      win: rows[0].win === 1,
      kills: rows[0].kills,
      deaths: rows[0].deaths,
      assists: rows[0].assists,
      acs: rows[0].acs,
      score: rows[0].score,
      agent: rows[0].agent,
      playedAt: rows[0].played_at,
      status: rows[0].status,
      payloadJson: rows[0].payload_json,
      createdAt: rows[0].created_at,
      sentAt: rows[0].sent_at,
      attempts: rows[0].attempts,
      lastError: rows[0].last_error,
    } : null;
  }

  /**
   * True si existe ALGÚN reporte para este match_id (cualquier jugador). Es
   * una vista global por partida (p. ej. detección de stacks), NO la
   * deduplicación por jugador: esa es `(match_id, puuid)` vía
   * `getValorantMatchReport`/`insertValorantMatchReport`.
   */
  async existsValorantMatchReport(matchId: string): Promise<boolean> {
    const rows = await this.selectRows<{ any_report: boolean }>(
      'SELECT COUNT(*) > 0 AS any_report FROM valorant_match_reports WHERE match_id = $1',
      [matchId],
    );
    return rows[0]?.any_report === true;
  }

  /**
   * True si el jugador ya tiene estado previo en `valorant_match_reports`
   * (cualquier reporte/historial registrado para su PUID). Lo usa el poller
   * para detectar el PRIMER ciclo de un jugador y sembrar su historial
   * reciente como visto (status `baseline`) sin publicar retroactivamente.
   */
  async hasValorantMatchReports(puuid: string): Promise<boolean> {
    const rows = await this.selectRows<{ any_report: boolean }>(
      'SELECT COUNT(*) > 0 AS any_report FROM valorant_match_reports WHERE puuid = $1',
      [puuid],
    );
    return rows[0]?.any_report === true;
  }

  /**
   * Racha de victorias de VALORANT inmediatamente ANTERIOR a la partida dada:
   * victorias consecutivas en `valorant_match_reports` (ordenadas por
   * `played_at` descendente, se detiene en la primera no-victoria, máximo 10
   * previas). La partida actual NO se incluye. La usa la etiqueta de destaque
   * "RACHA" de la tarjeta de crónica (`#cronicas-valorant`).
   */
  async valorantWinStreakBefore(puuid: string, playedAtMs: number): Promise<number> {
    const rows = await this.selectRows<{ win: number }>(
      `SELECT win FROM valorant_match_reports
        WHERE puuid = $1 AND played_at < $2
        ORDER BY played_at DESC
        LIMIT 10`,
      [puuid, playedAtMs],
    );
    let racha = 0;
    for (const row of rows) {
      if (row.win === 1) racha += 1;
      else break;
    }
    return racha;
  }

  /**
   * Inserta un reporte de Valorant. La restricción `ON CONFLICT (match_id,
   * puuid) DO NOTHING` garantiza la deduplicación POR JUGADOR Y PARTIDA: el
   * mismo reporte nunca se duplica, pero la MISMA partida registrada por
   * distintos miembros (premade) sí convive (cada uno con su puuid).
   */
  async insertValorantMatchReport(report: {
    matchId: string;
    puuid: string;
    discordId: string;
    gameName: string;
    tagLine: string;
    map: string;
    mode: string;
    teamId: number;
    won: boolean;
    /** Empate (rondas empatadas): se persiste como `win = 2`. */
    draw?: boolean;
    kills: number;
    deaths: number;
    assists: number;
    acs: number;
    score: number;
    /** Rondas del equipo del jugador (`teams.red/blue.rounds_won`); null = 0. */
    roundsWon?: number | null;
    /** Rondas perdidas del equipo del jugador (`teams.red/blue.rounds_lost`); null = 0. */
    roundsLost?: number | null;
    agent: string;
    playedAt: number;
    status: ValorantMatchReportStatus;
    payloadJson: string | null;
  }): Promise<boolean> {
    // Convención de la columna `win`: 1 victoria, 0 derrota, 2 empate.
    const winValor = report.draw === true ? 2 : report.won ? 1 : 0;
    const now = new Date().toISOString();
    const resultado = await this.pool.query(
      `INSERT INTO valorant_match_reports
         (match_id, puuid, discord_id, game_name, tag_line, map_name, mode,
          team_id, win, kills, deaths, assists, acs, score,
          rounds_won, rounds_perdidos, agent, played_at,
          status, payload_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       ON CONFLICT (match_id, puuid) DO NOTHING`,
      [
        report.matchId, report.puuid, report.discordId, report.gameName, report.tagLine,
        report.map, report.mode, report.teamId, winValor, report.kills,
        report.deaths, report.assists, report.acs, report.score,
        report.roundsWon ?? 0, report.roundsLost ?? 0, report.agent,
        report.playedAt, report.status, report.payloadJson, now,
      ],
    );
    return (resultado.rowCount ?? 0) > 0;
  }

  /** Marca un reporte como enviado**. */
  async markValorantMatchReportSent(matchId: string, puuid: string): Promise<void> {
    await this.pool.query(
      `UPDATE valorant_match_reports
       SET status = 'sent', sent_at = $1, last_error = NULL
       WHERE match_id = $2 AND puuid = $3 AND status = 'pending'`,
      [new Date().toISOString(), matchId, puuid],
    );
  }

  /** Marca un reporte como ignorado**. */
  async markValorantMatchReportIgnored(matchId: string, puuid: string, discordId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO valorant_match_reports
         (match_id, puuid, discord_id, game_name, tag_line, map_name, mode,
          team_id, win, kills, deaths, assists, acs, score,
          rounds_won, rounds_perdidos, agent, played_at,
          status, payload_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       ON CONFLICT (match_id, puuid) DO NOTHING`,
      [
        matchId, puuid, discordId, '', '', '', '', 0, 0, 0, 0, 0, 0, 0, 0, 0,
        '', 0, 'ignored', '', now,
      ],
    );
  }

  /** Marca un reporte como fallido**. */
  async markValorantMatchReportFailed(matchId: string, puuid: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE valorant_match_reports
       SET attempts = attempts + 1, last_error = $1
       WHERE match_id = $2 AND puuid = $3 AND status = 'pending'`,
      [error.slice(0, 500), matchId, puuid],
    );
  }

  /** Historial de partidas de Valorant de un usuario**. */
  async listValorantMatchHistory(puuid: string, limit = 20): Promise<{
    matchId: string;
    map: string;
    mode: string;
    won: boolean;
    kills: number;
    deaths: number;
    assists: number;
    acs: number;
    agent: string;
    playedAt: number;
    status: ValorantMatchReportStatus;
  }[]> {
    const rows = await this.selectRows<{
      match_id: string;
      map_name: string;
      mode: string;
      win: number;
      kills: number;
      deaths: number;
      assists: number;
      acs: number;
      agent: string;
      played_at: number;
      status: ValorantMatchReportStatus;
    }>(
      `SELECT match_id, map_name, mode, win, kills, deaths, assists, acs, agent, played_at, status
       FROM valorant_match_reports
       WHERE puuid = $1 AND win IS NOT NULL AND played_at IS NOT NULL
       ORDER BY played_at DESC
       LIMIT $2`,
      [puuid, limit],
    );
    return rows.map((row) => ({
      matchId: row.match_id,
      map: row.map_name,
      mode: row.mode,
      won: row.win === 1,
      kills: row.kills,
      deaths: row.deaths,
      assists: row.assists,
      acs: row.acs,
      agent: row.agent,
      playedAt: row.played_at,
      status: row.status,
    }));
  }

  /**
   * Historial de VALORANT PAGINADO del perfil público: misma consulta que
   * `listValorantMatchHistory` más OFFSET y el TOTAL de partidas con
   * resultado, para la paginación de `GET /api/profiles/:discordId`.
   */
  async listValorantMatchHistoryPaginado(
    puuid: string,
    limite: number,
    offset = 0,
  ): Promise<{
    partidas: {
      matchId: string;
      map: string;
      mode: string;
      won: boolean;
      kills: number;
      deaths: number;
      assists: number;
      acs: number;
      agent: string;
      playedAt: number;
      status: ValorantMatchReportStatus;
    }[];
    total: number;
  }> {
    const [rows, totales] = await Promise.all([
      this.selectRows<{
        match_id: string;
        map_name: string;
        mode: string;
        win: number;
        kills: number;
        deaths: number;
        assists: number;
        acs: number;
        agent: string;
        played_at: number;
        status: ValorantMatchReportStatus;
      }>(
        `SELECT match_id, map_name, mode, win, kills, deaths, assists, acs, agent, played_at, status
         FROM valorant_match_reports
         WHERE puuid = $1 AND win IS NOT NULL AND played_at IS NOT NULL
         ORDER BY played_at DESC
         LIMIT $2 OFFSET $3`,
        [puuid, limite, offset],
      ),
      this.selectRows<{ total: number }>(
        `SELECT COUNT(*) AS total FROM valorant_match_reports
         WHERE puuid = $1 AND win IS NOT NULL AND played_at IS NOT NULL`,
        [puuid],
      ),
    ]);
    return {
      partidas: rows.map((row) => ({
        matchId: row.match_id,
        map: row.map_name,
        mode: row.mode,
        won: row.win === 1,
        kills: row.kills,
        deaths: row.deaths,
        assists: row.assists,
        acs: row.acs,
        agent: row.agent,
        playedAt: row.played_at,
        status: row.status,
      })),
      total: totales[0]?.total ?? 0,
    };
  }

  // ── Estado de rango de VALORANT ─────────────────────────────────────────────

  /** Rango de Valorant de un usuario**. */
  async getValorantRankState(puuid: string): Promise<{
    tier: string;
    rankTier: number;
    updatedAt: string;
  } | null> {
    const rows = await this.selectRows<{
      tier: string;
      rank_tier: number;
      updated_at: string;
    }>(
      'SELECT tier, rank_tier, updated_at FROM valorant_rank_state WHERE puuid = $1',
      [puuid],
    );
    return rows[0] ? {
      tier: rows[0].tier,
      rankTier: rows[0].rank_tier,
      updatedAt: rows[0].updated_at,
    } : null;
  }

  /** Guarda el rango de Valorant**. */
  async saveValorantRankState(state: { puuid: string; tier: string; rankTier: number }): Promise<void> {
    await this.pool.query(
      `INSERT INTO valorant_rank_state (puuid, tier, rank_tier, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (puuid) DO UPDATE SET
         tier = EXCLUDED.tier,
         rank_tier = EXCLUDED.rank_tier,
         updated_at = EXCLUDED.updated_at`,
      [state.puuid, state.tier, state.rankTier, new Date().toISOString()],
    );
  }

  // ── Estado de sincronización de roles de VALORANT (valorant_role_sync) ────

  /**
   * Estado de sincronización de roles de VALORANT de un miembro: cuándo se
   * sincronizó por última vez el rango y el agente, y último valor resuelto.
   * null si nunca se ha sincronizado. Lo consume el worker de roles
   * (`valorantRoleWorker`) para no re-consultar a todos en cada vuelta.
   */
  async getValorantRoleSync(discordId: string): Promise<{
    rankSyncedAt: string | null;
    agentSyncedAt: string | null;
    lastRankTier: string | null;
    lastAgent: string | null;
  } | null> {
    const rows = await this.selectRows<{
      rank_synced_at: string | null;
      agent_synced_at: string | null;
      last_rank_tier: string | null;
      last_agent: string | null;
    }>(
      'SELECT rank_synced_at, agent_synced_at, last_rank_tier, last_agent FROM valorant_role_sync WHERE discord_id = $1',
      [discordId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      rankSyncedAt: row.rank_synced_at,
      agentSyncedAt: row.agent_synced_at,
      lastRankTier: row.last_rank_tier,
      lastAgent: row.last_agent,
    };
  }

  /**
   * Guarda (upsert) el estado de sincronización de roles de VALORANT. Los
   * campos ausentes (null/no pasados) conservan su valor anterior
   * (`COALESCE`): se puede actualizar solo el rango o solo el agente.
   */
  async saveValorantRoleSync(
    discordId: string,
    updates: {
      rankSyncedAt?: string | null;
      agentSyncedAt?: string | null;
      lastRankTier?: string | null;
      lastAgent?: string | null;
    },
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO valorant_role_sync
         (discord_id, rank_synced_at, agent_synced_at, last_rank_tier, last_agent, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (discord_id) DO UPDATE SET
         rank_synced_at = COALESCE(EXCLUDED.rank_synced_at, valorant_role_sync.rank_synced_at),
         agent_synced_at = COALESCE(EXCLUDED.agent_synced_at, valorant_role_sync.agent_synced_at),
         last_rank_tier = COALESCE(EXCLUDED.last_rank_tier, valorant_role_sync.last_rank_tier),
         last_agent = COALESCE(EXCLUDED.last_agent, valorant_role_sync.last_agent),
         updated_at = EXCLUDED.updated_at`,
      [
        discordId,
        updates.rankSyncedAt ?? null,
        updates.agentSyncedAt ?? null,
        updates.lastRankTier ?? null,
        updates.lastAgent ?? null,
        new Date().toISOString(),
      ],
    );
  }

  /**
   * Candidatos del worker de roles de VALORANT: miembros con
   * `valorant_enabled = TRUE` cuya sincronización de rango o de agente aún no
   * existe o está VENCIDA (anterior a `sinceIso`). Se ordenan primero los que
   * nunca se han sincronizado y luego los más antiguos, con límite de lote
   * (anti-saturación de HenrikDev: 3–5 cuentas por ciclo).
   */
  async listValorantRoleSyncCandidates(limit: number, sinceIso: string): Promise<string[]> {
    const safeLimit = Math.min(20, Math.max(1, Math.trunc(limit)));
    const rows = await this.selectRows<{ discord_id: string }>(
      `SELECT lu.discord_id
         FROM linked_users lu
         LEFT JOIN valorant_role_sync rs ON rs.discord_id = lu.discord_id
        WHERE lu.valorant_enabled = TRUE
          AND (
                rs.discord_id IS NULL
             OR rs.rank_synced_at IS NULL
             OR rs.rank_synced_at < $1
             OR rs.agent_synced_at IS NULL
             OR rs.agent_synced_at < $1
          )
        ORDER BY COALESCE(rs.rank_synced_at, '') ASC,
                 COALESCE(rs.agent_synced_at, '') ASC,
                 lu.discord_id ASC
        LIMIT $2`,
      [sinceIso, safeLimit],
    );
    return rows.map((row) => row.discord_id);
  }

  // ── Panel de administración (`admin_discord_messages` / `admin_audit_logs`) ──

  /** Fila cruda de `admin_discord_messages` → tipo de dominio. */
  private mapearMensajeAdmin(row: Record<string, unknown>): AdminDiscordMessage {
    return {
      id: Number(row.id),
      channelId: String(row.channel_id),
      messageId: String(row.message_id),
      title: row.title === null || row.title === undefined ? null : String(row.title),
      payloadJson:
        row.payload_json && typeof row.payload_json === 'object'
          ? (row.payload_json as Record<string, unknown>)
          : {},
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * Registra (o actualiza, si ya existe por `message_id`) una publicación del
   * panel de administración. `payloadJson` guarda el contenido normalizado para
   * poder recargarlo y editar el mensaje original de nuevo.
   */
  async guardarMensajeAdminDiscord(datos: {
    channelId: string;
    messageId: string;
    title: string | null;
    payloadJson: Record<string, unknown>;
    createdBy: string;
  }): Promise<AdminDiscordMessage> {
    const ahora = new Date().toISOString();
    const resultado = await this.pool.query(
      `INSERT INTO admin_discord_messages
         (channel_id, message_id, title, payload_json, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6)
       ON CONFLICT (message_id) DO UPDATE SET
         channel_id = EXCLUDED.channel_id,
         title = EXCLUDED.title,
         payload_json = EXCLUDED.payload_json,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        datos.channelId,
        datos.messageId,
        datos.title,
        JSON.stringify(datos.payloadJson),
        datos.createdBy,
        ahora,
      ],
    );
    return this.mapearMensajeAdmin((resultado.rows[0] ?? {}) as Record<string, unknown>);
  }

  /** Últimas publicaciones del panel (más recientes primero), para el historial web. */
  async listarMensajesAdminDiscord(limite = 50): Promise<AdminDiscordMessage[]> {
    const safeLimit = Math.min(200, Math.max(1, Math.trunc(limite)));
    const rows = await this.selectRows<Record<string, unknown>>(
      `SELECT * FROM admin_discord_messages ORDER BY updated_at DESC LIMIT $1`,
      [safeLimit],
    );
    return rows.map((row) => this.mapearMensajeAdmin(row));
  }

  /** Busca una publicación del panel por el `message_id` de Discord; null si no existe. */
  async obtenerMensajeAdminDiscord(messageId: string): Promise<AdminDiscordMessage | null> {
    const rows = await this.selectRows<Record<string, unknown>>(
      `SELECT * FROM admin_discord_messages WHERE message_id = $1 LIMIT 1`,
      [messageId],
    );
    return rows[0] !== undefined ? this.mapearMensajeAdmin(rows[0]) : null;
  }

  /** Borra el registro de una publicación del panel (tras eliminar el mensaje en Discord). */
  async borrarMensajeAdminDiscord(messageId: string): Promise<void> {
    await this.pool.query('DELETE FROM admin_discord_messages WHERE message_id = $1', [messageId]);
  }

  /**
   * Registra una entrada de auditoría del panel de administración (quién hizo
   * qué, sobre qué canal/mensaje y con qué detalle). Nunca lanza: la auditoría
   * jamás debe romper la operación principal.
   */
  async registrarAuditAdmin(datos: {
    actorId: string;
    actorName?: string | null;
    action: string;
    channelId?: string | null;
    messageId?: string | null;
    detailJson?: Record<string, unknown> | null;
  }): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO admin_audit_logs
           (actor_id, actor_name, action, channel_id, message_id, detail_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          datos.actorId,
          datos.actorName ?? null,
          datos.action,
          datos.channelId ?? null,
          datos.messageId ?? null,
          datos.detailJson ? JSON.stringify(datos.detailJson) : null,
          new Date().toISOString(),
        ],
      );
    } catch (error) {
      logger.warn('No se pudo registrar la auditoría del panel de administración', {
        action: datos.action,
        actorId: datos.actorId,
        error,
      });
    }
  }

  // ── Tarjeta de bienvenida (`discord_welcome_config`) ──────────────────────

  /** Fila cruda de `discord_welcome_config` → tipo de dominio. */
  private mapearConfigBienvenida(row: Record<string, unknown>): DiscordWelcomeConfig {
    return {
      enabled: row.enabled === true,
      backgroundUrl:
        row.background_url === null || row.background_url === undefined
          ? null
          : String(row.background_url),
      frameUrl:
        row.frame_url === null || row.frame_url === undefined ? null : String(row.frame_url),
      topText:
        row.top_text === null || row.top_text === undefined
          ? 'BIENVENIDO A LIGOLEYEN'
          : String(row.top_text),
      updatedBy:
        row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * Configuración activa de la tarjeta de bienvenida (fila única id=1);
   * null si el admin todavía nunca la guardó (el flujo de bienvenida usa el
   * embed clásico hasta que se configure).
   */
  async obtenerConfigBienvenida(): Promise<DiscordWelcomeConfig | null> {
    const rows = await this.selectRows<Record<string, unknown>>(
      'SELECT * FROM discord_welcome_config WHERE id = 1 LIMIT 1',
    );
    return rows[0] !== undefined ? this.mapearConfigBienvenida(rows[0]) : null;
  }

  /**
   * Guarda (upsert, fila única id=1) la configuración activa de la tarjeta de
   * bienvenida. `datos` llega ya normalizado por las rutas del panel; las
   * URLs se persisten TAL CUAL (https o null) y el texto superior con su
   * default. Devuelve la fila guardada.
   */
  async guardarConfigBienvenida(datos: {
    enabled: boolean;
    backgroundUrl: string | null;
    frameUrl: string | null;
    topText: string;
    updatedBy: string | null;
  }): Promise<DiscordWelcomeConfig> {
    const ahora = new Date().toISOString();
    const resultado = await this.pool.query(
      `INSERT INTO discord_welcome_config
         (id, enabled, background_url, frame_url, top_text, updated_by, created_at, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         background_url = EXCLUDED.background_url,
         frame_url = EXCLUDED.frame_url,
         top_text = EXCLUDED.top_text,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        datos.enabled,
        datos.backgroundUrl,
        datos.frameUrl,
        datos.topText,
        datos.updatedBy,
        ahora,
      ],
    );
    return this.mapearConfigBienvenida((resultado.rows[0] ?? {}) as Record<string, unknown>);
  }

  // ── Anuncios de noticias de LoL (`lol_news_announcements` / `lol_news_state`) ──

  /** Fila cruda de `lol_news_announcements` → tipo de dominio. */
  private mapearLolNewsAnnouncement(row: Record<string, unknown>): LolNewsAnnouncement {
    return {
      canonicalUrl: String(row.canonical_url),
      guid: row.guid === null || row.guid === undefined ? null : String(row.guid),
      source: String(row.source),
      category: String(row.category),
      title: String(row.title),
      summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
      imageUrl: row.image_url === null || row.image_url === undefined ? null : String(row.image_url),
      publishedAt:
        row.published_at === null || row.published_at === undefined ? null : String(row.published_at),
      channelId: row.channel_id === null || row.channel_id === undefined ? null : String(row.channel_id),
      messageId: row.message_id === null || row.message_id === undefined ? null : String(row.message_id),
      status: row.status === 'publicado' ? 'publicado' : 'sembrado',
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /** ¿Ya existe un anuncio procesado con esta URL canónica? (deduplicación). */
  async existeLolNewsAnnouncement(canonicalUrl: string): Promise<boolean> {
    const rows = await this.selectRows<{ existe: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM lol_news_announcements WHERE canonical_url = $1) AS existe',
      [canonicalUrl],
    );
    return rows[0]?.existe === true;
  }

  /**
   * ¿Ya existe un anuncio procesado con este GUID de Riot? (deduplicación
   * entre regiones: la misma noticia en es-mx/es-es comparte UUID aunque el
   * slug difiera, p. ej. `notas-de-la-version-14-10` vs `patch-14-10-notes`).
   */
  async existeLolNewsGuid(guid: string): Promise<boolean> {
    const rows = await this.selectRows<{ existe: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM lol_news_announcements WHERE guid = $1) AS existe',
      [guid],
    );
    return rows[0]?.existe === true;
  }

  /** Total de artículos registrados (sembrados + publicados); 0 = primer arranque. */
  async contarLolNewsAnnouncements(): Promise<number> {
    const rows = await this.selectRows<{ total: number }>(
      'SELECT COUNT(*)::int AS total FROM lol_news_announcements',
    );
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * Registra un artículo como procesado. `status` `sembrado` = historial
   * inicial del primer arranque (NO se publica); `publicado` = embed enviado a
   * Discord (guarda `channel_id`/`message_id`). Idempotente por
   * `canonical_url` (ON CONFLICT DO NOTHING: nunca re-procesa ni duplica).
   */
  async guardarLolNewsAnnouncement(datos: {
    canonicalUrl: string;
    guid: string | null;
    source: string;
    category: string;
    title: string;
    summary: string | null;
    imageUrl: string | null;
    publishedAt: string | null;
    status: 'sembrado' | 'publicado';
    channelId?: string | null;
    messageId?: string | null;
  }): Promise<void> {
    const ahora = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO lol_news_announcements
         (canonical_url, guid, source, category, title, summary, image_url,
          published_at, channel_id, message_id, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
       ON CONFLICT (canonical_url) DO NOTHING`,
      [
        datos.canonicalUrl,
        datos.guid,
        datos.source,
        datos.category,
        datos.title,
        datos.summary,
        datos.imageUrl,
        datos.publishedAt,
        datos.channelId ?? null,
        datos.messageId ?? null,
        datos.status,
        ahora,
      ],
    );
  }

  /** Últimos artículos registrados (más recientes primero), para el panel /admin. */
  async listarLolNewsAnnouncements(limite = 10): Promise<LolNewsAnnouncement[]> {
    const safeLimit = Math.min(50, Math.max(1, Math.trunc(limite)));
    const rows = await this.selectRows<Record<string, unknown>>(
      `SELECT * FROM lol_news_announcements
        ORDER BY COALESCE(published_at, '') DESC, updated_at DESC
        LIMIT $1`,
      [safeLimit],
    );
    return rows.map((row) => this.mapearLolNewsAnnouncement(row));
  }

  /** Conteos por estado (diagnóstico del panel /admin). */
  async contarLolNewsPorEstado(): Promise<{ sembrados: number; publicados: number }> {
    const rows = await this.selectRows<{ status: string; total: number }>(
      'SELECT status, COUNT(*)::int AS total FROM lol_news_announcements GROUP BY status',
    );
    let sembrados = 0;
    let publicados = 0;
    for (const row of rows) {
      if (row.status === 'publicado') publicados = Number(row.total);
      else sembrados = Number(row.total);
    }
    return { sembrados, publicados };
  }

  /** Fila cruda de `lol_news_state` → tipo de dominio. */
  private mapearLolNewsState(row: Record<string, unknown>): LolNewsState {
    return {
      enabled: row.enabled === true,
      lastRunAt: row.last_run_at === null || row.last_run_at === undefined ? null : String(row.last_run_at),
      lastResult:
        row.last_result_json && typeof row.last_result_json === 'object'
          ? (row.last_result_json as Record<string, unknown>)
          : null,
      updatedAt: String(row.updated_at),
    };
  }

  /** Estado del worker de noticias (default activado si aún no hay fila). */
  async obtenerEstadoLolNews(): Promise<LolNewsState> {
    const rows = await this.selectRows<Record<string, unknown>>(
      'SELECT * FROM lol_news_state WHERE id = 1 LIMIT 1',
    );
    if (rows[0] === undefined) {
      return { enabled: true, lastRunAt: null, lastResult: null, updatedAt: '' };
    }
    return this.mapearLolNewsState(rows[0]);
  }

  /** Guarda (upsert, fila única id=1) el estado del worker de noticias. */
  async guardarEstadoLolNews(datos: {
    enabled: boolean;
    lastRunAt: string | null;
    lastResult: Record<string, unknown> | null;
  }): Promise<LolNewsState> {
    const ahora = new Date().toISOString();
    const resultado = await this.pool.query(
      `INSERT INTO lol_news_state (id, enabled, last_run_at, last_result_json, updated_at)
       VALUES (1, $1, $2, $3::jsonb, $4)
       ON CONFLICT (id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         last_run_at = EXCLUDED.last_run_at,
         last_result_json = EXCLUDED.last_result_json,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [datos.enabled, datos.lastRunAt, datos.lastResult ? JSON.stringify(datos.lastResult) : null, ahora],
    );
    return this.mapearLolNewsState((resultado.rows[0] ?? {}) as Record<string, unknown>);
  }
}
