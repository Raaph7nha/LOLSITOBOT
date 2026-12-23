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
  user?: MeUser;
  lol?: MeLol;
}

export interface PublishRankingResult {
  ok: boolean;
  /** Destino real de la publicación: foro de galería (principal) o canal (fallback). */
  destination?: 'forum' | 'channel';
  /** Mensaje en #reportes-lolsito (fallback/sin foro). */
  messageId?: string;
  /** Hilo del foro de galería (destino principal). */
  threadId?: string;
  threadUrl?: string;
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
