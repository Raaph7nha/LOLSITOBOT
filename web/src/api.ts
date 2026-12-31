/**
 * Cliente REST del portal LIGOLEYEN.
 *
 * Resolución de la base de la API (`VITE_API_URL`):
 * - Si `VITE_API_URL` está definida, se usa tal cual (sin barra final).
 * - Desarrollo sin `VITE_API_URL`: mismo origen (`''`) y el dev server de
 *   Vite proxea `/api` → http://localhost:3000 (las cookies SameSite=Lax
 *   viajan same-origin y el login con Discord funciona sin fricción).
 * - Producción sin `VITE_API_URL`: `https://lolsitobot.onrender.com` (el SPA
 *   se sirve desde ese mismo origin, así que sigue siendo same-site).
 *
 * TODAS las peticiones usan `credentials: 'include'` (cookie de sesión
 * `lolsito_session` del backend). Además, el token firmado que el callback
 * OAuth2 entrega en el fragmento (`#token=...`) se guarda en `localStorage`
 * como respaldo y se envía como `Authorization: Bearer` —el backend acepta
 * cookie O header en `/api/auth/me`, `requireSession` y `logout`.
 */

import type {
  AdminMediaLoteResponse,
  AdminActionResult,
  AdminChannelsResponse,
  AdminMessagesResponse,
  AdminSendMessageBody,
  AdminSendMessageResult,
  AdminWelcomeGetResponse,
  AdminWelcomeSaveBody,
  AdminWelcomeSaveResponse,
  AdminWelcomeTestResponse,
  AdminNewsChannelResponse,
  AdminNewsGetResponse,
  AdminNewsSyncResponse,
  AdminNewsTestResponse,
  AdminNewsToggleResponse,
  ClashConfirmResult,
  ClashCurrentResponse,
  ClashResetResult,
  ClashRole,
  LeaderboardResponse,
  MeResponse,
  MiembroPerfil,
  PerfilBioResponse,
  PerfilDetalleResponse,
  PerfilesResponse,
  PostsResponse,
  PublishRankingResult,
} from './types';
import { normalizarRespuestaPerfiles } from './lib/perfiles';

const PRODUCTION_API = 'https://lolsitobot.onrender.com';

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

const configured = import.meta.env.VITE_API_URL?.trim();

export const API_BASE: string = configured
  ? stripTrailingSlash(configured)
  : import.meta.env.DEV
    ? ''
    : PRODUCTION_API;

/** Clave del respaldo del token de sesión en localStorage. */
const TOKEN_STORAGE_KEY = 'lolsito_token';

/** Token de sesión guardado como respaldo (null si no hay o storage bloqueado). */
export function getStoredToken(): string | null {
  try {
    const token = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    return token ? token : null;
  } catch {
    return null;
  }
}

/** Guarda el token firmado entregado por el callback OAuth2 (#token=...). */
export function setStoredToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // localStorage bloqueado: la cookie same-origin sigue funcionando.
  }
}

/** Descarta el respaldo local (logout o token inválido/expirado). */
export function clearStoredToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignorar
  }
}

/** Error de API con el `{ error, message }` uniforme del backend. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ApiError';
  }
}

/** Mensaje legible para mostrar en la UI ante un fallo. */
export function apiErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.message) return error.message;
  return fallback;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  // Respaldo Bearer: el token firmado que el callback dejó en localStorage.
  // El backend prioriza la cookie, pero acepta este header igual.
  const token = getStoredToken();
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });

  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const body = (data ?? {}) as { error?: string; message?: string };
    throw new ApiError(
      response.status,
      body.error ?? `http_${response.status}`,
      body.message,
    );
  }
  return data as T;
}

/** URL de entrada con Discord (navegación completa: el backend redirige al OAuth). */
export function discordLoginUrl(): string {
  return `${API_BASE}/api/auth/discord`;
}

export const api = {
  me: (): Promise<MeResponse> => apiFetch<MeResponse>('/api/auth/me'),
  logout: (): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST', body: '{}' }),
  leaderboard: (): Promise<LeaderboardResponse> => apiFetch<LeaderboardResponse>('/api/leaderboard'),
  posts: (): Promise<PostsResponse> => apiFetch<PostsResponse>('/api/posts'),

  // ── Perfiles y Scouting de la comunidad (`/api/profiles*`) ──

  /**
   * Listado público de miembros con cuentas vinculadas. `q` busca por nombre
   * de Discord o Riot ID; `juego` filtra por `lol` o `valorant`.
   *
   * TOLERANTE con la forma de la respuesta del backend: puede devolver el
   * array raíz de miembros directamente o el objeto envoltorio
   * `{ updatedAt, perfiles }`; ambas formas se aceptan y cada miembro se
   * normaliza contra campos ausentes/`null` (`normalizarRespuestaPerfiles`).
   */
  profiles: async (
    params?: { q?: string; juego?: 'lol' | 'valorant' },
  ): Promise<MiembroPerfil[]> => {
    const query = new URLSearchParams();
    if (params?.q) query.set('q', params.q);
    if (params?.juego) query.set('juego', params.juego);
    const qs = query.toString();
    const data = await apiFetch<PerfilesResponse | MiembroPerfil[]>(
      `/api/profiles${qs ? `?${qs}` : ''}`,
    );
    return normalizarRespuestaPerfiles(data);
  },

  /**
   * Perfil completo de un miembro: cuentas vinculadas con su Top 3
   * (campeones por maestría / agentes más jugados) e historial paginado de la
   * cuenta `cuenta` (por defecto la primera del miembro).
   */
  profile: (
    discordId: string,
    params?: { cuenta?: string; pagina?: number; limite?: number },
  ): Promise<PerfilDetalleResponse> => {
    const query = new URLSearchParams();
    if (params?.cuenta) query.set('cuenta', params.cuenta);
    if (params?.pagina) query.set('pagina', String(params.pagina));
    if (params?.limite) query.set('limite', String(params.limite));
    const qs = query.toString();
    return apiFetch<PerfilDetalleResponse>(
      `/api/profiles/${encodeURIComponent(discordId)}${qs ? `?${qs}` : ''}`,
    );
  },

  /**
   * Actualiza la descripción pública del perfil PROPIO (requiere sesión). El
   * backend sanea el texto (sin menciones/URLs/Markdown, máx. 280 caracteres);
   * `null` la deja sin descripción.
   */
  updateProfileBio: (bio: string | null): Promise<PerfilBioResponse> =>
    apiFetch<PerfilBioResponse>('/api/profiles/bio', {
      method: 'POST',
      body: JSON.stringify({ bio }),
    }),
  /**
   * Publica el ranking en Discord. Por defecto el backend lo envía al chat
   * general `#chat-ligoleyen` (o al foro de galería si está configurado);
   * `channelId` permite elegir un canal explícito del servidor.
   */
  publishRanking: (channelId?: string): Promise<PublishRankingResult> =>
    apiFetch<PublishRankingResult>('/api/posts/publish-ranking', {
      method: 'POST',
      body: JSON.stringify(channelId ? { channelId } : {}),
    }),
  clashCurrent: (): Promise<ClashCurrentResponse> =>
    apiFetch<ClashCurrentResponse>('/api/clash/current'),
  clashConfirm: (role: ClashRole, championName?: string | null): Promise<ClashConfirmResult> =>
    apiFetch<ClashConfirmResult>('/api/clash/confirm', {
      method: 'POST',
      body: JSON.stringify({ role, championName: championName ?? null }),
    }),
  clashReset: (): Promise<ClashResetResult> =>
    apiFetch<ClashResetResult>('/api/clash/reset', {
      method: 'POST',
      body: '{}',
    }),

  // ── Panel de administración (`/api/admin/discord/*`, solo DISCORD_ADMIN_IDS) ──

  /** Canales de texto/anuncios del guild para el selector del panel. */
  adminChannels: (): Promise<AdminChannelsResponse> =>
    apiFetch<AdminChannelsResponse>('/api/admin/discord/channels'),

  /** Historial de publicaciones del panel (embeds enviados desde la web). */
  adminMessages: (): Promise<AdminMessagesResponse> =>
    apiFetch<AdminMessagesResponse>('/api/admin/discord/messages'),

  /** Publica un mensaje nuevo o edita uno existente (`messageId`). */
  adminSendMessage: (body: AdminSendMessageBody): Promise<AdminSendMessageResult> =>
    apiFetch<AdminSendMessageResult>('/api/admin/discord/messages', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Elimina el mensaje en Discord y borra su registro del historial. */
  adminDeleteMessage: (messageId: string): Promise<{ ok: boolean; messageId: string }> =>
    apiFetch<{ ok: boolean; messageId: string }>(
      `/api/admin/discord/messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE' },
    ),

  /** Acciones internas: publicar_panel_vinculacion | sincronizar_usuario | sincronizar_todos. */
  adminAction: (body: {
    action: 'publicar_panel_vinculacion' | 'sincronizar_usuario' | 'sincronizar_todos';
    channelId?: string;
    discordUserId?: string;
  }): Promise<AdminActionResult> =>
    apiFetch<AdminActionResult>('/api/admin/discord/actions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Carga masiva de stickers (lote ≤ 10, PNG/APNG 320×320 ≤ 512 KB c/u). */
  adminStickers: (
    stickers: Array<{
      nombre: string;
      nombreArchivo: string;
      imageDataUrl: string;
      descripcion: string;
      tags: string;
      /** Encuadre de la normalización 320×320: `contain` (transparente) o `cover` (centrado). */
      modo?: 'contain' | 'cover';
    }>,
  ): Promise<AdminMediaLoteResponse> =>
    apiFetch<AdminMediaLoteResponse>('/api/admin/discord/stickers', {
      method: 'POST',
      body: JSON.stringify({ stickers }),
    }),

  /** Carga masiva de sonidos de soundboard (lote ≤ 10, audio ≤ 512 KB c/u). */
  adminSoundboardSounds: (
    sonidos: Array<{
      nombre: string;
      nombreArchivo: string;
      audioDataUrl: string;
      emoji?: string;
    }>,
  ): Promise<AdminMediaLoteResponse> =>
    apiFetch<AdminMediaLoteResponse>('/api/admin/discord/soundboard-sounds', {
      method: 'POST',
      body: JSON.stringify({ sonidos }),
    }),

  // ── Configurador de tarjeta de bienvenida (`/api/admin/discord/welcome`) ──

  /** Configuración activa de la tarjeta + si Cloudinary está configurado. */
  adminWelcomeGet: (): Promise<AdminWelcomeGetResponse> =>
    apiFetch<AdminWelcomeGetResponse>('/api/admin/discord/welcome'),

  /** Guarda la configuración activa (reemplazo completo; subidas opcionales). */
  adminWelcomeSave: (body: AdminWelcomeSaveBody): Promise<AdminWelcomeSaveResponse> =>
    apiFetch<AdminWelcomeSaveResponse>('/api/admin/discord/welcome', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * Prueba la tarjeta compuesta en el canal de bienvenida (nunca pinguea a
   * nadie). Sin body usa la configuración guardada; con body = campos del
   * configurador, los guarda antes de probar.
   */
  adminWelcomeTest: (body?: AdminWelcomeSaveBody): Promise<AdminWelcomeTestResponse> =>
    apiFetch<AdminWelcomeTestResponse>('/api/admin/discord/welcome/test', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),

  // ── Anuncios automáticos de noticias de LoL (`/api/admin/discord/news*`) ──

  /** Estado completo del sistema de anuncios de noticias de LoL. */
  adminNewsGet: (): Promise<AdminNewsGetResponse> =>
    apiFetch<AdminNewsGetResponse>('/api/admin/discord/news'),

  /** Activa/desactiva el worker de noticias. */
  adminNewsToggle: (enabled: boolean): Promise<AdminNewsToggleResponse> =>
    apiFetch<AdminNewsToggleResponse>('/api/admin/discord/news/toggle', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  /** Cambia el canal de anuncios (`bot_channels` → `lol_news`). */
  adminNewsChannel: (channelId: string): Promise<AdminNewsChannelResponse> =>
    apiFetch<AdminNewsChannelResponse>('/api/admin/discord/news/channel', {
      method: 'POST',
      body: JSON.stringify({ channelId }),
    }),

  /** Fuerza una revisión inmediata de noticias (mismo tick del worker). */
  adminNewsSync: (): Promise<AdminNewsSyncResponse> =>
    apiFetch<AdminNewsSyncResponse>('/api/admin/discord/news/sync', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /** Publica una prueba (noticia más reciente, footer 🧪, sin ping). */
  adminNewsTest: (): Promise<AdminNewsTestResponse> =>
    apiFetch<AdminNewsTestResponse>('/api/admin/discord/news/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
};
