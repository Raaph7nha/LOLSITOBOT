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
 * `lolsito_session` del backend).
 */

import type {
  ClashConfirmResult,
  ClashCurrentResponse,
  ClashResetResult,
  ClashRole,
  LeaderboardResponse,
  MeResponse,
  PostsResponse,
  PublishRankingResult,
} from './types';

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
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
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
  leaderboard: (): Promise<LeaderboardResponse> => apiFetch<LeaderboardResponse>('/api/leaderboard'),
  posts: (): Promise<PostsResponse> => apiFetch<PostsResponse>('/api/posts'),
  publishRanking: (): Promise<PublishRankingResult> =>
    apiFetch<PublishRankingResult>('/api/posts/publish-ranking', {
      method: 'POST',
      body: '{}',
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
};