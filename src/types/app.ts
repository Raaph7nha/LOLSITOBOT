import type { RankSnapshot, RankedQueueType } from './riot.js';

export type RankedQueueKey = 'solo' | 'flex';

/**
 * Preferencia de alertas automáticas de LOLSITO por usuario (`linked_users.alert_mode`):
 * - `normal`: alertas públicas con mención (comportamiento histórico), sujetas a
 *   cooldown/cupo/límites y a digest nocturno/anti-spotlight.
 * - `quiet`: nunca alertas sueltas con mención; los eventos se acumulan en
 *   `pending_digest_events` y salen solo en el digest resumen (sin menciones).
 * - `off`: sin alertas públicas (los eventos se descartan limpiamente).
 */
export type UserAlertMode = 'normal' | 'quiet' | 'off';

export interface RankSet {
  solo: RankSnapshot;
  flex: RankSnapshot;
}

/**
 * Fila completa de `linked_users` (vista de BD): los campos de LoL pueden ser
 * NULL cuando el miembro se vincula ÚNICAMENTE para VALORANT
 * (`/vincular ... juego: valorant` — las vinculaciones de LoL y VALORANT son
 * independientes). Para consumidores de LoL existe `LinkedUser` (campos de
 * LoL no nulos); `getLinkedUserByDiscordId` devuelve null en filas solo de
 * VALORANT para que los pollers/comandos de LoL las ignoren automáticamente.
 */
export interface LinkedAccount {
  discordId: string;
  /** PUID universal de la cuenta principal de LoL; null = vinculado solo a VALORANT. */
  puuid: string | null;
  gameName: string | null;
  tagLine: string | null;
  historyInitialized: boolean;
  linkedAt: string;
  /** Discord id de quien ejecutó la vinculación (null = histórica/desconocida). */
  linkedByDiscordId: string | null;
  /**
   * Momento (ISO) en que se intentó por UNA única vez notificar por DM la
   * confirmación de vinculación con carta de perfil; null = pendiente.
   */
  linkDmNotifiedAt: string | null;
  /** Preferencia de alertas automáticas (default `normal`); la gestiona `/alertas`. */
  alertMode: UserAlertMode;
  /**
   * Cuenta de VALORANT del miembro (`Nombre#TAG` en `linked_users.valorant_riot_id`);
   * null = usa su cuenta principal de LoL en ambos juegos (fallback
   * `game_name#tag_line`), con compatibilidad total con el flujo histórico.
   */
  valorantRiotId: string | null;
  /**
   * PUUID universal de la cuenta de VALORANT (`linked_users.valorant_puuid`);
   * null = no resuelto (validación best-effort contra la API) o sin cuenta de
   * VALORANT vinculada aparte. Se usa para deduplicar (una misma cuenta no
   * puede pertenecer a dos miembros) y para el poller de VALORANT.
   */
  valorantPuuid: string | null;
  /**
   * Opt-in estricto del poller de VALORANT (`linked_users.valorant_enabled`):
   * solo con TRUE el poller escanea la cuenta. Marcado por `/vincular` con
   * `juego: valorant` o `juego: ambos`; `juego: lol` lo deja FALSE salvo que
   * conserve `valorant_riot_id`.
   */
  valorantEnabled: boolean;
  /**
   * PUID universal de la cuenta SECUNDARIA de LoL del miembro
   * (`linked_users.lol_secondary_puuid`); null = sin segunda cuenta de LoL.
   * La cuenta principal de LoL (`puuid`/`game_name`/`tag_line`) permanece
   * intacta: todas las vinculaciones existentes siguen siendo automáticamente
   * el LoL Principal. Un mismo miembro no puede registrar el mismo PUID en
   * ambos slots de LoL.
   */
  lolSecondaryPuuid: string | null;
  /** Riot ID (nombre) de la cuenta secundaria de LoL; null = sin secundaria. */
  lolSecondaryGameName: string | null;
  /** TAG de la cuenta secundaria de LoL; null = sin secundaria. */
  lolSecondaryTagLine: string | null;
  /**
   * Descripción pública del perfil comunitario (`linked_users.profile_bio`):
   * texto saneado de hasta 280 caracteres; null = sin descripción. La edita el
   * miembro con `/perfil-bio` en Discord o desde el portal web
   * (`POST /api/profiles/bio`).
   */
  profileBio: string | null;
}

/**
 * Usuario vinculado CON datos de LoL válidos: las filas cuyo `puuid`,
 * `game_name` y `tag_line` no son NULL. Las vinculaciones solo-VALORANT se
 * exponen como `LinkedAccount` (o null en `getLinkedUserByDiscordId`), de modo
 * que workers y comandos de LoL las ignoran sin comprobaciones extra.
 */
export interface LinkedUser
  extends Omit<LinkedAccount, 'puuid' | 'gameName' | 'tagLine'> {
  puuid: string;
  gameName: string;
  tagLine: string;
}

/**
 * Evento de alerta pendiente de digest (tabla `pending_digest_events`): acumula
 * las alertas menores retenidas por el anti-spotlight (franja nocturna, ventana
 * de un solo usuario, `alert_mode = quiet` o límite global del canal) hasta
 * publicarlas en un único mensaje resumen sin menciones.
 */
export interface PendingDigestEvent {
  id: number;
  discordId: string;
  triggerType: string;
  championName: string | null;
  matchId: string | null;
  /** Texto del comentario (puede contener la mención `<@discordId>` original). */
  content: string;
  /** Nombre visible (`GameName#TAG`) para el digest sin menciones crudas. */
  displayName: string;
  /**
   * Estadísticas clave compactas del evento (p. ej.
   * `KDA 10/16/13 · Solo/Dúo · 4 derrotas seguidas`); null si el evento no
   * las tenía. Se muestran en las líneas del digest.
   */
  statsText: string | null;
  createdAt: string;
  publishedAt: string | null;
}

export type MatchReportStatus = 'pending' | 'sent' | 'ignored' | 'baseline';

export interface MatchReportRow {
  matchId: string;
  puuid: string;
  discordId: string;
  queueId: number | null;
  championId: number | null;
  win: boolean | null;
  playedAt: number | null;
  status: MatchReportStatus;
  payloadJson: string | null;
  createdAt: string;
  sentAt: string | null;
  attempts: number;
  lastError: string | null;
}

export type LeagueRole = 'top' | 'jungle' | 'mid' | 'adc' | 'support';

export interface StreakInfo {
  kind: 'win' | 'loss';
  count: number;
}

export interface MatchPerformance {
  matchId: string;
  queueId: number;
  championId: number;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  teamKills: number;
  damageToChampions: number;
  teamDamage: number;
  visionScore: number;
  cs: number;
  role: string | null;
  gameDurationSeconds: number;
  gameCreation: number;
  gameVersion: string;
}

export interface MatchReportPayload extends MatchPerformance {
  puuid: string;
  riotId: string;
  streak: StreakInfo | null;
  /**
   * true = la partida corresponde a la cuenta SECUNDARIA de LoL del miembro
   * (`lol_secondary_puuid`); el embed lo aclara para no confundirla con la
   * cuenta Principal. Ausente/false = cuenta Principal (retrocompatible con
   * payloads ya guardados en `match_reports.payload_json`).
   */
  cuentaSecundaria?: boolean;
}

export type RankChangeKind =
  | 'promoted'
  | 'demoted'
  | 'demoted_division'
  | 'demoted_tier'
  | 'lp_loss'
  | 'placed'
  | 'unranked';

export interface RankChange {
  kind: RankChangeKind;
  queueType: RankedQueueType;
}

// ── Scheduler persistente (scheduled_jobs) ─────────────────────────────────

export type ScheduledJobType = 'clash' | 'skins' | 'weekly_report';
export type ScheduledJobSchedule = 'weekly' | 'interval';

export interface ScheduledJob {
  jobKey: string;
  jobType: ScheduledJobType;
  name: string;
  channelId: string;
  scheduleKind: ScheduledJobSchedule;
  /** 0 = domingo … 6 = sábado (solo jobs semanales). */
  dayOfWeek: number | null;
  /** Hora (America/Bogota) y minuto del disparo. */
  hour: number;
  minute: number;
  /** Periodo entre ejecuciones (solo jobs por intervalo). */
  intervalMinutes: number | null;
  enabled: boolean;
  lastRunAt: string | null;
}

export interface DefaultScheduledJob {
  jobKey: string;
  jobType: ScheduledJobType;
  name: string;
  channelId: string;
  scheduleKind: ScheduledJobSchedule;
  dayOfWeek: number | null;
  hour: number;
  minute: number;
  intervalMinutes: number | null;
}

// ── Clash (clash_events + clash_signups) ───────────────────────────────────

export type ClashEventStatus = 'abierto' | 'cerrado';
export type ClashSignupRole = 'voy' | 'suplente';

export interface ClashEvent {
  id: number;
  title: string;
  description: string | null;
  channelId: string;
  messageId: string | null;
  startsAt: string;
  createdBy: string;
  status: ClashEventStatus;
  reminder24hSent: boolean;
  reminder1hSent: boolean;
  createdAt: string;
  /** id del evento nativo de Discord (GuildScheduledEvent) asociado, o null. */
  discordEventId: string | null;
  /** URL del banner IA alojado en Cloudinary (NULL = sin banner hostado). */
  bannerUrl: string | null;
  /** public_id del banner en Cloudinary (NULL = no hostado o sin limpieza). */
  bannerPublicId: string | null;
}

export interface ClashSignup {
  eventId: number;
  discordId: string;
  role: ClashSignupRole;
}

// ── Roster de Clash del portal web (clash_rosters) ──────────────────────────

/** Las 5 líneas del roster web (claves JSONB en mayúsculas). */
export type ClashRosterRole = 'TOP' | 'JUNGLE' | 'MIDDLE' | 'BOTTOM' | 'UTILITY';

/** Estado del roster: `open` reclutando · `confirmed` 5/5 confirmado. */
export type ClashRosterStatus = 'open' | 'confirmed';

/**
 * Estandarte ocupado por un jugador dentro de `clash_rosters.slots`: el único
 * jugador por línea (un Discord id nunca ocupa dos líneas a la vez).
 */
export interface ClashSlot {
  /** Discord id (snowflake) del jugador que ocupa la línea. */
  discordId: string;
  /** Riot ID legible (`Nombre#TAG`) congelado al confirmar. */
  riotId: string;
  /** Tier de la última clasificatoria leída (p. ej. `GOLD`; null = sin dato). */
  tier: string | null;
  /** Rango legible congelado al confirmar (p. ej. `Oro II · 45 LP`). */
  rank: string;
  /** Campeón elegido para la línea (nombre canónico; null = sin elegir). */
  championName: string | null;
  /** Momento (ISO) en que el jugador ocupó/actualizó su estandarte. */
  confirmedAt: string;
}

/** Mapa completo de los 5 estandartes (siempre las 5 claves presentes). */
export type ClashRosterSlots = Record<ClashRosterRole, ClashSlot | null>;

/** Roster activo de Clash del portal web (tabla `clash_rosters`). */
export interface ClashRoster {
  id: number;
  title: string;
  /** Etiqueta del horario programado del Clash (NULL = sin programar). */
  scheduledLabel: string | null;
  slots: ClashRosterSlots;
  status: ClashRosterStatus;
  /** URL del póster 5/5 (Cloudinary `ligoleyen/squads` o splash de Riot). */
  posterUrl: string | null;
  /** Mensaje del anuncio oficial publicado en #clash-torneos. */
  discordMessageId: string | null;
  updatedAt: string;
}

// ── Configuración de canales del bot (bot_channels) ────────────────────────

export interface BotChannelConfig {
  featureKey: string;
  guildId: string;
  channelId: string;
  readOnly: boolean;
}

// ── Canales de voz temporales (temp_voice_channels) ────────────────────────

export interface TempVoiceChannel {
  channelId: string;
  guildId: string;
  parentId: string | null;
  ownerId: string;
  /** Momento desde el cual el canal está vacío (NULL si hay gente). */
  emptySince: Date | null;
  createdAt: Date;
}

// ── Salas de voz temporales de juegos (game_voice_rooms) ────────────────────

/**
 * Sala de voz temporal Join-to-Create de un juego de la comunidad (Roblox /
 * TFT / Dofus Retro / Valorant). Solo los canales registrados aquí se borran
 * al vaciarse (ni antes ni después): los canales fijos del servidor nunca se
 * tocan, ni siquiera después de un reinicio de Render.
 */
export interface GameVoiceRoom {
  channelId: string;
  guildId: string;
  ownerId: string;
  /** Categoría padre donde vive la sala (categoría del juego). */
  categoryId: string | null;
  /** Canal de texto `chat-*` donde se publicó el anuncio con botón. */
  announceChannelId: string | null;
  /** Mensaje de anuncio publicado (embed + botón `vc_request:<channelId>`). */
  announceMessageId: string | null;
  /** Momento desde el cual la sala está vacía (NULL si hay gente). */
  emptySince: Date | null;
}

// ── Estado del mensaje vivo de la guía del servidor (server_info_state) ─────

/**
 * Estado persistido del mensaje vivo de la guía del servidor: deduplica la
 * mención `@everyone` de la primera publicación y guarda el hash del
 * contenido publicado para auto-editar solo cuando cambia.
 */
export interface ServerInfoState {
  guildId: string;
  channelId: string;
  messageId: string | null;
  contentHash: string | null;
  initialAnnounced: boolean;
  updatedAt: string;
}

// ── Avisos de scouting en vivo (live_scout_alerts) ──────────────────────────

/**
 * Aviso de scouting/stack publicado para una partida en curso. La PK
 * (guild, game, channel) garantiza un único aviso activo por partida y canal
 * (dedupe persistente ante reinicios de Render). `endedAt` se marca cuando la
 * partida finaliza (2 ciclos consecutivos sin `gameId` activo en el worker).
 */
export interface LiveScoutAlert {
  guildId: string;
  gameId: string;
  channelId: string;
  messageId: string | null;
  membersHash: string | null;
  createdAt: string;
  endedAt: string | null;
}

// ── Salas privadas de stack (stack_rooms) ───────────────────────────────────

export type StackRoomMode =
  | 'Ranked Flex'
  | 'Solo/Dúo'
  | 'ARAM'
  | 'Clash / Custom'
  | 'Amigos / Ilimitado';
export type StackRoomStatus = 'open' | 'closed';

/**
 * Sala de voz privada creada al entrar a `CREAR`: visible pero bloqueada
 * (`@everyone` sin Connect), con configuración del stack (modo, cupos,
 * búsqueda de gente) y lifecycle de vacíos (`empty_since`, sweeper de 30 s).
 */
export interface StackRoom {
  channelId: string;
  guildId: string;
  leaderId: string;
  mode: StackRoomMode;
  lookingForPlayers: boolean;
  /** Plazas máximas; `0` = ∞ ilimitado (modo Amigos, `userLimit = 0`). */
  maxSlots: number;
  status: StackRoomStatus;
  emptySince: string | null;
  createdAt: string;
  /** Canal donde se publicó la tarjeta del grupo (#chat-ligoleyen). */
  announcementChannelId: string | null;
  /** Mensaje de anuncio publicado (para actualizarlo/borrarlo). */
  announcementMessageId: string | null;
}

// ── Eventos personalizados (custom_events) ──────────────────────────────────

export type CustomEventStatus = 'scheduled' | 'started';

/** Respuesta de asistencia: ✅ Voy, 🤔 Tal vez o ❌ Paso (quitar de ambos). */
export type CustomEventRsvp = 'going' | 'maybe' | 'remove';

/**
 * Evento personalizado (`/crear-evento`): ARAM con amigos, watch party, otros
 * juegos… con evento nativo de Discord (`discord_event_id`), botones de
 * asistencia (`going_ids`/`maybe_ids` JSONB) y avisos automáticos 1 h antes y
 * al iniciar (`reminded_1h_at`/`started_announced_at` deduplican atómicamente).
 */
export interface CustomEvent {
  id: number;
  guildId: string;
  channelId: string;
  messageId: string | null;
  discordEventId: string | null;
  title: string;
  description: string | null;
  /** Inicio (ISO; se muestra en America/Bogota). */
  startsAt: string;
  createdBy: string;
  goingIds: string[];
  maybeIds: string[];
  /** Momento del aviso «1 hora antes» (NULL = pendiente). */
  reminded1hAt: string | null;
  /** Momento del anuncio de inicio (NULL = pendiente). */
  startedAnnouncedAt: string | null;
  status: CustomEventStatus;
  createdAt: string;
  /** URL del banner IA alojado en Cloudinary (NULL = sin banner hostado). */
  bannerUrl: string | null;
  /** public_id del banner en Cloudinary (NULL = no hostado o sin limpieza). */
  bannerPublicId: string | null;
}

// ── Salas interactivas de /buscar-equipo (party_lobbies) ────────────────────

/** Modalidades seleccionables en el comando `/buscar-equipo`. */
export type PartyLobbyMode =
  | 'Flex (5v5)'
  | 'Dúo SoloQ (2)'
  | 'ARAM / Normales (5)'
  | 'Clash (5v5)';

/** `open` reclutando · `full` completa · `closed` cerrada · `expired` caducada. */
export type PartyLobbyStatus = 'open' | 'full' | 'closed' | 'expired';

/** Claves de cupo de la sala: las 5 líneas + Fill. */
export type PartySlotKey = 'top' | 'jg' | 'mid' | 'adc' | 'supp' | 'fill';

/**
 * Sala interactiva publicada en #chat-ligoleyen por `/buscar-equipo`: cupos
 * por rol (JSONB rol → Discord id), botones persistentes vía `message_id`
 * (sobreviven a reinicios de Render), cooldown de 10 min del «llamar
 * faltantes» (`last_ping_at`), póster IA de la escuadra (`poster_url`) y
 * expiración automática a las 2 h (`status = 'expired'`).
 */
export interface PartyLobby {
  id: number;
  /** Mensaje del embed publicado (clave de los botones persistentes). */
  messageId: string | null;
  channelId: string;
  creatorId: string;
  mode: PartyLobbyMode;
  /** Integrantes necesarios para `full` (2 en Dúo, 5 en el resto). */
  targetSize: number;
  note: string | null;
  /** Rol → Discord id del miembro que lo ocupa (solo cupos ocupados). */
  slots: Partial<Record<PartySlotKey, string>>;
  status: PartyLobbyStatus;
  /** Último «llamar faltantes» (cooldown de 10 min). */
  lastPingAt: string | null;
  /** URL del póster IA (Cloudinary) o splash de Data Dragon como respaldo. */
  posterUrl: string | null;
  createdAt: string;
}

// ── Reportes de VALORANT ──────────────────────────────────────────────────────

/** Estado de reporte de partida de Valorant**. */
export type ValorantMatchReportStatus = 'pending' | 'sent' | 'ignored' | 'baseline';

/** Estadísticas de un jugador en una partida de Valorant**. */
export interface ValorantMatchStats {
  puuid: string;
  discordId: string;
  gameName: string;
  tagLine: string;
  matchId: string;
  map: string;
  mode: string;
  teamId: number; // 1 o 2
  won: boolean;
  /**
   * Empate (rondas del equipo empatadas con las del rival): el poller publica
   * `Victoria`/`Derrota`/`Empate`; en BD se guarda como `win = 2`
   * (1 victoria, 0 derrota, 2 empate). Las rachas de victorias solo cuentan
   * `win = 1`.
   */
  draw?: boolean;
  kills: number;
  deaths: number;
  assists: number;
  acs: number; // Average Combat Score
  score: number;
  /** Rondas ganadas por el equipo del jugador (HenrikDev `teams.*.rounds_won`). */
  roundsWon?: number | null;
  /** Rondas perdidas por el equipo del jugador (HenrikDev `teams.*.rounds_lost`). */
  roundsLost?: number | null;
  agent: string;
  playedAt: number;
  status: ValorantMatchReportStatus;
  payloadJson: string | null;
  createdAt: string;
  sentAt: string | null;
  attempts: number;
  lastError: string | null;
}

/** Estado de rango de Valorant**. */
export interface ValorantRankStateRecord {
  puuid: string;
  tier: string;
  rankTier: number; // 0-8 para Iron I a Radiant
  updatedAt: string;
}

// ── Panel de administración (portal web `/admin`) ───────────────────────────

/**
 * Publicación registrada en `admin_discord_messages`: un mensaje/embed enviado
 * o editado desde el panel web, con su payload normalizado para poder
 * recargarlo y editarlo de nuevo sin perder configuración.
 */
export interface AdminDiscordMessage {
  id: number;
  channelId: string;
  messageId: string;
  /** Título legible de la publicación (el `title` del embed, si lo tenía). */
  title: string | null;
  /** Payload normalizado `{ content, embed }` del mensaje publicado. */
  payloadJson: Record<string, unknown>;
  /** Discord id del admin que creó la publicación. */
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Entrada de auditoría del panel (`admin_audit_logs`). */
export interface AdminAuditEntry {
  id: number;
  actorId: string;
  actorName: string | null;
  action: string;
  channelId: string | null;
  messageId: string | null;
  detailJson: Record<string, unknown> | null;
  createdAt: string;
}

// ── Tarjeta de bienvenida (`/admin` → `discord_welcome_config`) ─────────────

// ── Anuncios automáticos de noticias de League of Legends ────────────────────

/** Categoría semántica de una noticia de LoL (deriva de tags/categoría). */
export type LolNewsCategory = 'patch-notes' | 'game-updates';

/**
 * Articulo de noticia de LoL extraído de `leagueoflegends.com`
 * (`__NEXT_DATA__` → `articleCardGrid.items`). `canonicalUrl` ignora el
 * prefijo de locale (`/es-mx/` vs `/es-es/`) para deduplicar equivalentes.
 */
export interface LolNewsArticle {
  /** URL canónica sin locale (clave de deduplicación). */
  canonicalUrl: string;
  /** GUID del artículo (UUID de `analytics.contentId` sin sufijo de locale). */
  guid: string | null;
  title: string;
  category: LolNewsCategory;
  /** Feed de donde se raspó: `game-updates` o `patch-notes`. */
  source: string;
  /** Fecha de publicación ISO-8601; null si el feed no la trae. */
  publishedAt: string | null;
  /** Resumen en texto plano (HTML saneado), vacío si no hay. */
  summary: string;
  /** URL https de la imagen de portada; null si no existe. */
  imageUrl: string | null;
  /** URL original (con locale) tal cual la trajo el feed. */
  sourceUrl: string;
}

/** Fila de `lol_news_announcements`: control de anuncios publicados/sembrados. */
export interface LolNewsAnnouncement {
  canonicalUrl: string;
  guid: string | null;
  source: string;
  category: string;
  title: string;
  summary: string | null;
  imageUrl: string | null;
  publishedAt: string | null;
  channelId: string | null;
  messageId: string | null;
  /** `sembrado` (historial inicial sin publicar) o `publicado`. */
  status: 'sembrado' | 'publicado';
  createdAt: string;
  updatedAt: string;
}

/** Estado del worker de noticias (`lol_news_state`, fila única id=1). */
export interface LolNewsState {
  enabled: boolean;
  lastRunAt: string | null;
  lastResult: Record<string, unknown> | null;
  updatedAt: string;
}

/**
 * Configuración activa de la tarjeta de bienvenida del panel `/admin`
 * (fila única de `discord_welcome_config`): fondo y marco/círculo central
 * opcionales (URLs https, normalmente de Cloudinary), texto superior y si el
 * compositor reemplaza al embed clásico en `guildMemberAdd`.
 */
export interface DiscordWelcomeConfig {
  /** true = `guildMemberAdd` publica la tarjeta compuesta; false = embed clásico. */
  enabled: boolean;
  /** URL https del fondo de la tarjeta (null = fondo degradado de respaldo). */
  backgroundUrl: string | null;
  /** URL https del marco/círculo central superpuesto (opcional). */
  frameUrl: string | null;
  /** Texto superior quemado en la tarjeta (default `BIENVENIDO A LIGOLEYEN`). */
  topText: string;
  /** Discord id del admin que guardó la configuración (auditoría cruzada). */
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}
