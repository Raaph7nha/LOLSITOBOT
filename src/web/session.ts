import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/**
 * Sesiones ligeras del portal web LIGOLEYEN (Fase 1).
 *
 * - Token de sesión: `base64url(JSON payload).HMAC-SHA256(payload, secret)`
 *   firmado con `DISCORD_CLIENT_SECRET`. Sin estado en servidor: al verificar
 *   se recalcula la firma y se comprueba `exp`.
 * - Cookies HttpOnly + SameSite=Lax (`Secure` solo tras HTTPS): la cookie de
 *   sesión dura 7 días; la de estado OAuth (`lolsito_oauth_state`) dura 10
 *   minutos y protege el callback contra CSRF.
 */

/** Cookie HttpOnly con el token de sesión firmado. */
export const SESSION_COOKIE = 'lolsito_session';

/** Cookie HttpOnly efímera con el `state` del flujo OAuth2 (anti-CSRF). */
export const OAUTH_STATE_COOKIE = 'lolsito_oauth_state';

/** Duración de la sesión web (7 días). */
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** Duración del `state` OAuth2 (10 minutos). */
export const OAUTH_STATE_MAX_AGE_SECONDS = 10 * 60;

/** Payload del token de sesión (claims mínimos del portal web). */
export interface SessionPayload {
  /** Discord id (snowflake) del usuario autenticado. */
  sub: string;
  /** Username global de Discord (sin discriminated). */
  username: string;
  /** Hash del avatar de Discord (null = avatar por defecto). */
  avatar: string | null;
  /** true si el usuario tiene cuenta Riot vinculada en Neon al iniciar sesión. */
  linked: boolean;
  /** Emitido en segundos (epoch). */
  iat: number;
  /** Expira en segundos (epoch). */
  exp: number;
}

/** Firma HMAC-SHA256 (base64url) de un payload ya serializado. */
function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

/**
 * Firma un token de sesión: `base64url(payload).firma`. Nunca lanza.
 */
export function signSessionToken(payload: SessionPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

/**
 * Verifica un token de sesión: firma HMAC-SHA256 constante en tiempo y
 * expiración. Devuelve el payload o null si el token es inválido, está
 * alterado o expiró (nunca lanza).
 */
export function verifySessionToken(token: string, secret: string): SessionPayload | null {
  const separator = token.lastIndexOf('.');
  if (separator <= 0 || separator === token.length - 1) return null;

  const body = token.slice(0, separator);
  const signature = token.slice(separator + 1);

  const expected = Buffer.from(sign(body, secret), 'utf8');
  const received = Buffer.from(signature, 'utf8');
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  ) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const payload = parsed as Record<string, unknown>;
  if (typeof payload.sub !== 'string' || !payload.sub) return null;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
  if (payload.exp * 1000 <= Date.now()) return null;

  return {
    sub: payload.sub,
    username: typeof payload.username === 'string' ? payload.username : '',
    avatar: typeof payload.avatar === 'string' && payload.avatar ? payload.avatar : null,
    linked: payload.linked === true,
    iat: typeof payload.iat === 'number' ? payload.iat : 0,
    exp: payload.exp,
  };
}

/** Payload recién firmado con expiración `maxAgeSeconds` desde ahora. */
export function createSessionPayload(
  user: { id: string; username: string; avatar: string | null },
  linked: boolean,
  maxAgeSeconds: number = SESSION_MAX_AGE_SECONDS,
): SessionPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: user.id,
    username: user.username,
    avatar: user.avatar,
    linked,
    iat: now,
    exp: now + maxAgeSeconds,
  };
}

/** `cookie: a=1; b=2` → `{ a: '1', b: '2' }` (valores URL-decodificados). */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

/**
 * Token de sesión de la request: primero la cookie HttpOnly (mismo origen es
 * lo normal) y, como respaldo para frontends en otros subdominios o con
 * cookies bloqueadas por el navegador, el header `Authorization: Bearer
 * <token>` que el front guarda en localStorage tras el callback OAuth2.
 */
export function extractSessionToken(req: IncomingMessage): string | null {
  const fromCookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (fromCookie) return fromCookie;
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

/**
 * ¿La request llegó por HTTPS? Equivalente funcional a `app.set('trust
 * proxy', 1)` de Express: este servidor es `node:http` puro (sin Express),
 * así que la confianza se resuelve leyendo el PRIMER valor de
 * `X-Forwarded-Proto`, que es el que añade el balanceador de Render. Si no
 * hay proxy (desarrollo local) se usa el esquema de `WEB_ORIGIN`.
 */
export function requestIsSecure(req: IncomingMessage, webOrigin: string): boolean {
  const forwarded = req.headers['x-forwarded-proto'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(',')[0]?.trim().toLowerCase();
  if (first === 'https') return true;
  if (first === 'http') return false;
  return webOrigin.startsWith('https://');
}

export interface CookieOptions {
  /** Segundos de vida; 0/negativo = cookie de sesión (muere al cerrar). */
  maxAgeSeconds?: number;
  /** Marca `Secure` (solo enviar tras HTTPS). */
  secure?: boolean;
  /** Por defecto `/`. */
  path?: string;
  /** Por defecto `Lax` (compatible con el redirect del OAuth2 de Discord). */
  sameSite?: 'Lax' | 'Strict' | 'None';
}

/** Construye una cookie `Set-Cookie` con los atributos estándar del portal. */
export function buildCookie(name: string, value: string, options: CookieOptions = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${options.path ?? '/'}`);
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, options.maxAgeSeconds)}`);
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`);
  if (options.secure) parts.push('Secure');
  parts.push('HttpOnly');
  return parts.join('; ');
}

/** Cookie que expira inmediatamente (limpia la anterior). */
export function expiredCookie(name: string, options: CookieOptions = {}): string {
  return buildCookie(name, '', { ...options, maxAgeSeconds: 0 });
}

/** Nonce aleatorio URL-safe (estado OAuth2). */
export function randomState(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * URL de avatar de Discord: CDN si hay hash; si no, el embed determinista por
 * id (`(id >> 22) % 6`). El id es un snowflake (> 2^53): se usa BigInt.
 */
export function discordAvatarUrl(discordId: string, avatar: string | null): string {
  if (avatar) return `https://cdn.discordapp.com/avatars/${discordId}/${avatar}.png`;
  let index = 0;
  try {
    index = Number((BigInt(discordId) >> 22n) % 6n);
  } catch {
    index = 0;
  }
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}