/**
 * Contrato REST del portal LIGOLEYEN (espejo de `src/web/*` del backend).
 * Todas las respuestas llegan con `credentials: 'include'` (cookies de sesión).
 */

export interface RankInfo {
  tier: string;
  division: string | null;
  leaguePoints: number;
  wins: number;
  losses: number;
  /** Rango legible congelado por el backend (p. ej. `Oro II · 45 LP`). */
  rank: string;
}

export interface StreakInfo {
  kind: 'win' | 'loss';
  count: number;
}

export interface LastRoastInfo {
  triggerType: string;
  championName: string | null;
  /** `secure_url` cacheada en Cloudinary (`ligoleyen/roasts`); null si no hay. */
  imageUrl: string | null;
  /** Texto del comentario publicado; null en registros históricos. */
  content: string | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  discordId: string;
  riotId: string;
  solo: RankInfo | null;
  flex: RankInfo | null;
  streak: StreakInfo | null;
  mainChampion: string | null;
  lastRoast: LastRoastInfo | null;
  /**
   * Slot del vínculo LoL de la fila: un mismo miembro puede aparecer dos
   * veces (cuenta principal y secundaria), cada una con su propio Riot ID y
   * rango. Las backend antiguas no envían el campo (se asume `principal`).
   */
  cuenta?: 'principal' | 'secundaria';
  /**
   * Puesto OFICIAL 1-based del ranking, calculado de forma determinista en el
   * backend tras ordenar y deduplicar. La columna `#` lo muestra siempre, sin
   * importar el filtro de visualización activo (backends antiguos: `undefined`
   * → se usa el índice de visualización como respaldo).
   */
  posicion?: number;
}

export interface LeaderboardResponse {
  updatedAt: string;
  entries: LeaderboardEntry[];
}

export interface PostItem {
  id: number;
  discordId: string;
  riotId: string | null;
  triggerType: string;
  championName: string | null;
  matchId: string | null;
  imageUrl: string | null;
  /** Comentario sarcástico generado por gemini-3.5-flash-lite. */
  content: string | null;
  createdAt: string;
}

export interface PostsResponse {
  updatedAt: string;
  posts: PostItem[];
}

export interface MeUser {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string;
}

export interface MeLol {
  linked: boolean;
  riotId: string | null;
  linkedAt: string | null;
}

export interface MeResponse {
  authenticated: boolean;
  /** true si la sesión pertenece a DISCORD_ADMIN_IDS (muestra la pestaña /admin). */
  admin?: boolean;
  user?: MeUser;
  lol?: MeLol;
}

export interface PublishRankingResult {
  ok: boolean;
  /**
   * El endpoint del ranking SIEMPRE publica como mensaje directo en un canal
   * de texto (chat general `#chat-ligoleyen` por defecto); ya no usa el foro.
   */
  destination?: 'channel';
  /** Mensaje publicado en el canal de destino. */
  messageId?: string;
  channelId?: string;
}

export type ClashRole = 'TOP' | 'JUNGLE' | 'MIDDLE' | 'BOTTOM' | 'UTILITY';

export interface ClashSlot {
  discordId: string;
  riotId: string;
  tier: string | null;
  rank: string;
  championName: string | null;
  confirmedAt: string;
}

export type ClashRosterSlots = Record<ClashRole, ClashSlot | null>;

export interface ClashRoster {
  id: number;
  title: string;
  scheduledLabel: string | null;
  status: 'open' | 'confirmed';
  /** URL del póster 5/5 (Cloudinary `ligoleyen/squads`); null mientras se genera. */
  posterUrl: string | null;
  discordMessageId: string | null;
  updatedAt: string;
  slots: ClashRosterSlots;
}

export interface ClashMember {
  discordId: string;
  riotId: string;
  rankText: string;
  tier: string | null;
  inSlot: ClashRole | null;
}

export interface ClashCurrentResponse {
  roster: ClashRoster;
  members: ClashMember[];
}

export interface ClashConfirmResult {
  ok: boolean;
  completed: boolean;
  movedFrom: ClashRole | null;
  roster: ClashRoster;
}

export interface ClashResetResult {
  ok: boolean;
  roster: ClashRoster;
}

// ── Panel de administración (`/api/admin/discord/*`) ────────────────────────

/** Canal de texto/anuncios del guild (selector del panel admin). */
export interface AdminChannel {
  id: string;
  nombre: string;
  tipo: 'texto' | 'anuncios';
  categoria: string | null;
}

export interface AdminChannelsResponse {
  guildId: string;
  channels: AdminChannel[];
}

/** Field individual del embed del constructor web. */
export interface AdminEmbedField {
  name: string;
  value: string;
  inline: boolean;
}

/** Embed normalizado que devuelve el backend (payload del historial). */
export interface AdminEmbedPayload {
  title: string | null;
  description: string | null;
  /** Color en entero 24 bits (null = color por defecto de Discord). */
  color: number | null;
  url: string | null;
  thumbnailUrl: string | null;
  imageUrl: string | null;
  footerText: string | null;
  fields: AdminEmbedField[];
  /** true si la imagen principal se subió como archivo (no es recargable como URL). */
  imagenPrincipalSubida?: boolean;
  /** true si la miniatura se subió como archivo (no es recargable como URL). */
  miniaturaSubida?: boolean;
}

/** Payload guardado en `admin_discord_messages.payload_json`. */
export interface AdminMessagePayload {
  content: string | null;
  embed: AdminEmbedPayload | null;
  origen?: string;
  /** 'vinculacion' cuando el registro es el panel interactivo de vinculación. */
  panel?: string;
}

/** Fila del historial de publicaciones del panel. */
export interface AdminMessageRecord {
  id: number;
  channelId: string;
  messageId: string;
  title: string | null;
  payload: AdminMessagePayload;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminMessagesResponse {
  messages: AdminMessageRecord[];
}

/** Body de `POST /api/admin/discord/messages`. */
export interface AdminSendMessageBody {
  channelId: string;
  /** Si se pasa, edita el mensaje original en vez de crear uno nuevo. */
  messageId?: string;
  content?: string;
  embed?: {
    title?: string;
    description?: string;
    color?: string;
    url?: string;
    thumbnailUrl?: string;
    imageUrl?: string;
    footerText?: string;
    fields?: AdminEmbedField[];
  };
  /** Data URL base64 de la imagen principal subida (≤ 8 MB). */
  imageDataUrl?: string;
  /** Data URL base64 de la miniatura subida (≤ 8 MB). */
  thumbnailDataUrl?: string;
  /** Webhook del canal (opcional); si se pasa, el envío va por el webhook. */
  webhookUrl?: string;
}

export interface AdminSendMessageResult {
  ok: boolean;
  editado: boolean;
  messageId: string;
  channelId: string;
}

export interface AdminActionResult {
  ok: boolean;
  enCurso?: boolean;
  total?: number;
  messageId?: string;
  channelId?: string;
  discordUserId?: string;
  lol?: { ok: boolean; rankRole: string | null; lineRole: string | null; championRole: string | null; note?: string };
  valorant?: { ok: boolean; rankRole: string | null; agentRole: string | null; note?: string };
}

// ── Carga masiva de stickers y sonidos (`/api/admin/discord/*`) ──────────────

/** Resultado por archivo de un lote de carga masiva. */
export interface AdminMediaResultado {
  nombre: string;
  estado: 'creado' | 'error';
  motivo?: string;
  id?: string;
}

/** Resumen numérico del lote. */
export interface AdminMediaResumen {
  total: number;
  creados: number;
  errores: number;
  omitidosValidacion: number;
}

export interface AdminMediaLoteResponse {
  ok: boolean;
  resultados: AdminMediaResultado[];
  resumen: AdminMediaResumen;
}

// ── Configurador de tarjeta de bienvenida (`/api/admin/discord/welcome`) ────

/** Configuración activa de la tarjeta de bienvenida (fila de Neon). */
export interface AdminWelcomeConfig {
  /** true = guildMemberAdd publica la tarjeta compuesta; false = embed clásico. */
  enabled: boolean;
  /** URL https del fondo (null = degradado de respaldo del compositor). */
  backgroundUrl: string | null;
  /** URL https del marco/círculo central superpuesto (opcional). */
  frameUrl: string | null;
  /** Texto superior quemado en la tarjeta (default `BIENVENIDO A LIGOLEYEN`). */
  topText: string;
  /** Discord id del admin que guardó la configuración; null si es el default. */
  updatedBy: string | null;
  /** ISO del último guardado; null si el admin nunca la guardó. */
  updatedAt: string | null;
}

/** Body de `POST /api/admin/discord/welcome` (reemplazo completo). */
export interface AdminWelcomeSaveBody {
  enabled: boolean;
  topText?: string;
  /** URL https del fondo; '' o null = quitar el fondo. */
  backgroundUrl?: string | null;
  /** URL https del marco; '' o null = quitar el marco. */
  frameUrl?: string | null;
  /** Data URL base64 del fondo subido (≤ 8 MB); tiene prioridad sobre la URL. */
  backgroundDataUrl?: string;
  /** Data URL base64 del marco subido (≤ 8 MB); tiene prioridad sobre la URL. */
  frameDataUrl?: string;
}

export interface AdminWelcomeGetResponse {
  config: AdminWelcomeConfig;
  /** true si hay credenciales CLOUDINARY_* (la UI ofrece subida de archivos). */
  cloudinaryConfigured: boolean;
}

export interface AdminWelcomeSaveResponse {
  ok: boolean;
  config: AdminWelcomeConfig;
}

/** Capas compuestas en la tarjeta de una prueba (diagnóstico en la UI). */
export interface AdminWelcomeCapas {
  fondo: boolean;
  avatar: boolean;
  marco: boolean;
  texto: boolean;
}

export interface AdminWelcomeTestResponse {
  ok: boolean;
  messageId: string;
  channelId: string;
  channelName: string;
  capas: AdminWelcomeCapas;
  /** true si alguna capa usó su fallback (fondo/marco/avatar no disponibles). */
  usoFallback: boolean;
  config: AdminWelcomeConfig;
}

// ── Anuncios automáticos de noticias de LoL (`/api/admin/discord/news*`) ──

/** Artículo registrado en `lol_news_announcements` (para la lista del panel). */
export interface AdminNewsAnuncio {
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
  /** `sembrado` = historial inicial sin publicar; `publicado` = ya en Discord. */
  status: 'sembrado' | 'publicado';
  createdAt: string;
  updatedAt: string;
}

/** Estado del worker de noticias (`lol_news_state`). */
export interface AdminNewsEstado {
  enabled: boolean;
  lastRunAt: string | null;
  lastResult: Record<string, unknown> | null;
  updatedAt: string;
}

export interface AdminNewsGetResponse {
  estado: AdminNewsEstado;
  conteos: { sembrados: number; publicados: number };
  /** Últimos 10 artículos registrados (más recientes primero). */
  ultimos: AdminNewsAnuncio[];
  /** Canal activo y su origen (`config` = override del admin, `default` = fijo). */
  canal: { channelId: string; origen: 'config' | 'default' };
  canalPorDefecto: string;
}

export interface AdminNewsToggleResponse {
  ok: boolean;
  estado: AdminNewsEstado;
}

export interface AdminNewsChannelResponse {
  ok: boolean;
  canal: { channelId: string; origen: 'config' };
}

export interface AdminNewsSyncResponse {
  ok: boolean;
  estado: AdminNewsEstado;
}

export interface AdminNewsTestResponse {
  ok: boolean;
  /** Título de la noticia publicada de prueba (null si falló). */
  titulo: string | null;
}

// ── Perfiles y Scouting de la comunidad (`/api/profiles*`) ──────────────────

/** Rango de LoL de un perfil (mismo formato que `RankInfo` del leaderboard). */
export interface RangoLolPerfil {
  tier: string | null;
  division: string | null;
  leaguePoints: number;
  wins: number;
  losses: number;
  /** Rango legible congelado (p. ej. `Oro II · 45 LP`; `Sin clasificar`). */
  rank: string;
}

/** Rango de VALORANT guardado en `valorant_rank_state`. */
export interface RangoValorantPerfil {
  tier: string;
  rankTier: number;
  /** Etiqueta legible para la UI. */
  etiqueta: string;
}

/** Claves estables de las cuentas de un perfil (selector de la web). */
export type ClaveCuentaPerfil = 'lol-principal' | 'lol-secundaria' | 'valorant';

/** Cuenta vinculada de un miembro con su rango actual. */
export interface CuentaPerfil {
  clave: ClaveCuentaPerfil;
  juego: 'lol' | 'valorant';
  riotId: string;
  etiquetaCuenta: 'principal' | 'secundaria';
  rango: {
    solo: RangoLolPerfil | null;
    flex: RangoLolPerfil | null;
    valorant: RangoValorantPerfil | null;
  };
}

/** Tarjeta pública de un miembro (vista principal `/perfiles`). */
export interface MiembroPerfil {
  discordId: string;
  nombre: string;
  avatarUrl: string;
  /** Descripción general saneada; null si el miembro no tiene. */
  bio: string | null;
  cuentas: CuentaPerfil[];
}

export interface PerfilesResponse {
  updatedAt: string;
  perfiles: MiembroPerfil[];
}

/** Campeón del Top 3 de maestría (arte oficial de Data Dragon). */
export interface TopCampeonPerfil {
  championId: number;
  nombre: string;
  nivel: number;
  puntos: number;
  imageUrl: string | null;
}

/** Agente del Top 3 más jugados (retrato oficial de valorant-api.com). */
export interface TopAgentePerfil {
  nombre: string;
  partidas: number;
  imageUrl: string | null;
}

/** Top 3 por cuenta: campeones (LoL) o agentes (VALORANT). */
export type Top3Perfil =
  | { tipo: 'campeones'; campeones: TopCampeonPerfil[] }
  | { tipo: 'agentes'; agentes: TopAgentePerfil[] };

/** Partida de LoL del historial guardado (`match_reports`). */
export interface PartidaLoLPPerfil {
  matchId: string;
  queueId: number | null;
  championId: number | null;
  championNombre: string | null;
  win: boolean;
  playedAt: number | null;
}

/** Partida de VALORANT del historial guardado (`valorant_match_reports`). */
export interface PartidaValorantPerfil {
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

/** Historial paginado de la cuenta seleccionada del detalle. */
export interface HistorialPerfil {
  juego: 'lol' | 'valorant';
  partidas: PartidaLoLPPerfil[] | PartidaValorantPerfil[];
  total: number;
  pagina: number;
  limite: number;
  totalPaginas: number;
}

/** Cuenta del detalle con su Top 3 e historial (historial solo la seleccionada). */
export interface CuentaPerfilDetalle extends CuentaPerfil {
  top3: Top3Perfil | null;
  historial: HistorialPerfil | null;
}

/** Respuesta de `GET /api/profiles/:discordId`. */
export interface PerfilDetalleResponse {
  discordId: string;
  usuario: { nombre: string; avatarUrl: string };
  bio: string | null;
  cuentaSeleccionada: ClaveCuentaPerfil;
  cuentas: CuentaPerfilDetalle[];
}

/** Respuesta de `POST /api/profiles/bio`. */
export interface PerfilBioResponse {
  ok: boolean;
  bio: string | null;
}
