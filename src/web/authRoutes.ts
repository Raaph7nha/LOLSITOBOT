import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppConfig } from '../config/env.js';
import { logger } from '../utils/logger.js';
import type { WebContext } from './context.js';
import { HttpError, sendError, sendJson } from './http.js';
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SECONDS,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  buildCookie,
  createSessionPayload,
  discordAvatarUrl,
  expiredCookie,
  extractSessionToken,
  parseCookies,
  requestIsSecure,
  randomState,
  signSessionToken,
  verifySessionToken,
} from './session.js';

/**
 * Autenticación ligera del portal web con Discord OAuth2 (scope `identify`).
 *
 * - `GET /api/auth/discord`: redirige a `discord.com/oauth2/authorize` con un
 *   `state` aleatorio también guardado en una cookie HttpOnly (anti-CSRF).
 * - `GET /api/auth/discord/callback`: verifica el `state`, intercambia el
 *   `code` por un access token, obtiene `id`/`username`/`avatar` del usuario,
 *   comprueba si tiene cuenta Riot vinculada en Neon, firma un token de
 *   sesión HMAC-SHA256 con `DISCORD_CLIENT_SECRET` y redirige de forma segura
 *   a `WEB_ORIGIN` (`/?auth=ok#token=...` o `/?auth=error`). El token firmado
 *   también viaja en el fragmento como respaldo Bearer para el front (los
 *   fragments no llegan al servidor ni quedan en logs).
 * - `GET /api/auth/me`: perfil autenticado (cookie de sesión o respaldo
 *   `Authorization: Bearer`) + vínculo de LoL (null si no está vinculado).
 * - `POST /api/auth/logout`: expira la cookie de sesión (idempotente).
 */

/** Endpoints oficiales de Discord OAuth2. */
const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const DISCORD_TOKEN_URL = 'https://discord.com/api/oauth2/token';
const DISCORD_USER_URL = 'https://discord.com/api/users/@me';

/** Presupuesto de tiempo de las llamadas a Discord (ms). */
const DISCORD_TIMEOUT_MS = 15_000;

/**
 * Callback por defecto cuando no hay `DISCORD_REDIRECT_URI`: en Render se
 * deriva de `RENDER_EXTERNAL_URL`; en local, `http://localhost:{PORT}`.
 */
export function defaultRedirectUri(): string {
  const external = process.env.RENDER_EXTERNAL_URL?.trim();
  const base = external || `http://localhost:${process.env.PORT || 3000}`;
  return `${base.replace(/\/+$/, '')}/api/auth/discord/callback`;
}

/** `WEB_ORIGIN` sin barra final, para construir redirects seguros. */
function webOriginBase(config: AppConfig): string {
  return config.webOrigin.replace(/\/+$/, '');
}

/** Usuario devuelto por `GET /users/@me` (solo los campos que usamos). */
interface DiscordApiUser {
  id?: string;
  username?: string;
  global_name?: string | null;
  avatar?: string | null;
}

/**
 * `GET /api/auth/discord`: inicia el flujo OAuth2 (scope `identify`). Sin
 * `DISCORD_CLIENT_SECRET` responde 503 (el portal funciona en modo lectura).
 */
export async function handleDiscordLogin(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { config } = ctx;
  if (!config.discordClientSecret) {
    sendError(res, 503, 'oauth_not_configured', 'Falta DISCORD_CLIENT_SECRET en el servidor.');
    return;
  }

  // HTTPS detectado tras el balanceador de Render (X-Forwarded-Proto) o por
  // el esquema de WEB_ORIGIN: marca la cookie de estado OAuth como `Secure`.
  const secure = requestIsSecure(req, config.webOrigin);
  const state = randomState();
  const redirectUri = config.discordRedirectUri ?? defaultRedirectUri();
  const authorize = new URL(DISCORD_AUTHORIZE_URL);
  authorize.searchParams.set('client_id', config.discordClientId);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('scope', 'identify');
  authorize.searchParams.set('state', state);
  authorize.searchParams.set('prompt', 'consent');

  res.setHeader(
    'Set-Cookie',
    buildCookie(OAUTH_STATE_COOKIE, state, {
      maxAgeSeconds: OAUTH_STATE_MAX_AGE_SECONDS,
      secure,
      sameSite: 'Lax',
    }),
  );
  res.writeHead(302, { Location: authorize.toString() });
  res.end();
}

/** Intercambia el `code` por un access token de Discord; lanza si falla. */
async function exchangeCodeForToken(
  config: AppConfig,
  code: string,
  redirectUri: string,
): Promise<string> {
  const secret = config.discordClientSecret;
  if (!secret) throw new HttpError(503, 'oauth_not_configured');

  const body = new URLSearchParams({
    client_id: config.discordClientId,
    client_secret: secret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
  });

  const response = await fetch(DISCORD_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body,
    signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    logger.warn('Discord rechazó el intercambio del code OAuth2', {
      status: response.status,
      detail,
    });
    throw new HttpError(502, 'oauth_token_failed', 'Discord rechazó el intercambio del código.');
  }
  const data = (await response.json()) as { access_token?: string };
  if (!data.access_token) throw new HttpError(502, 'oauth_token_failed');
  return data.access_token;
}

/** Perfil básico (`identify`) del usuario autenticado en Discord. */
async function fetchDiscordUser(accessToken: string): Promise<DiscordApiUser> {
  const response = await fetch(DISCORD_USER_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
  });
  if (!response.ok) throw new HttpError(502, 'oauth_user_failed');
  return (await response.json()) as DiscordApiUser;
}

/**
 * `GET /api/auth/discord/callback`: valida `state`+`code`, obtiene el perfil,
 * firma la sesión y redirige a `WEB_ORIGIN`. Cualquier fallo redirige a
 * `WEB_ORIGIN/?auth=error` (nunca filtra el motivo al navegador).
 */
export async function handleDiscordCallback(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { config } = ctx;
  const url = new URL(req.url ?? '/', 'http://localhost');
  const originBase = webOriginBase(config);
  const failRedirect = `${originBase}/?auth=error`;
  // HTTPS detrás del balanceador de Render (X-Forwarded-Proto; equivalente
  // funcional a `trust proxy = 1`): la cookie de sesión —7 días, HttpOnly,
  // SameSite=Lax, Path=/— viaja marcada `Secure`.
  const secure = requestIsSecure(req, config.webOrigin);

  if (!config.discordClientSecret) {
    sendError(res, 503, 'oauth_not_configured');
    return;
  }

  // Anti-CSRF: el `state` de la query debe coincidir con la cookie del login.
  const cookies = parseCookies(req.headers.cookie);
  const state = url.searchParams.get('state');
  const expectedState = cookies[OAUTH_STATE_COOKIE];
  if (!state || !expectedState || state !== expectedState) {
    logger.warn('Callback OAuth2 con state inválido o ausente');
    res.setHeader('Set-Cookie', expiredCookie(OAUTH_STATE_COOKIE, { secure }));
    res.writeHead(302, { Location: failRedirect });
    res.end();
    return;
  }

  const code = url.searchParams.get('code');
  const oauthError = url.searchParams.get('error');
  if (oauthError || !code) {
    res.setHeader('Set-Cookie', expiredCookie(OAUTH_STATE_COOKIE, { secure }));
    res.writeHead(302, { Location: failRedirect });
    res.end();
    return;
  }

  try {
    const redirectUri = config.discordRedirectUri ?? defaultRedirectUri();
    const accessToken = await exchangeCodeForToken(config, code, redirectUri);
    const profile = await fetchDiscordUser(accessToken);
    if (!profile.id || !profile.username) {
      throw new HttpError(502, 'oauth_user_failed');
    }

    // ¿Tiene cuenta Riot vinculada en Neon? (solo se informa; el vínculo real
    // se crea con /vincular en Discord).
    const linked =
      (await ctx.services.database.getLinkedUserByDiscordId(profile.id).catch(() => null)) !== null;

    const token = signSessionToken(
      createSessionPayload(
        { id: profile.id, username: profile.username, avatar: profile.avatar ?? null },
        linked,
      ),
      config.discordClientSecret,
    );

    res.setHeader(
      'Set-Cookie',
      [
        buildCookie(SESSION_COOKIE, token, {
          maxAgeSeconds: SESSION_MAX_AGE_SECONDS,
          secure,
          sameSite: 'Lax',
        }),
        expiredCookie(OAUTH_STATE_COOKIE, { secure }),
      ].join(', '),
    );
    logger.info('Sesión web iniciada vía Discord OAuth2', {
      discordId: profile.id,
      linked,
    });
    // El token firmado también viaja en el FRAGMENTO (#token=...) como
    // respaldo: el front lo guarda en localStorage y lo envía como
    // `Authorization: Bearer` cuando la cookie no viaja (otro subdominio o
    // cookies bloqueadas), y lo borra de la URL de inmediato.
    res.writeHead(302, {
      Location: `${originBase}/?auth=ok#token=${encodeURIComponent(token)}`,
    });
    res.end();
  } catch (error) {
    logger.error('Falló el callback OAuth2 de Discord', { error });
    res.setHeader('Set-Cookie', expiredCookie(OAUTH_STATE_COOKIE, { secure }));
    res.writeHead(302, { Location: failRedirect });
    res.end();
  }
}

/**
 * `GET /api/auth/me`: perfil autenticado (cookie de sesión o respaldo
 * `Authorization: Bearer`) y su vínculo de LoL. Sin sesión válida → 401
 * `{ authenticated: false }`.
 */
export async function handleMe(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { config } = ctx;
  // Cookie de sesión (mismo origen) o respaldo Bearer del front (localStorage).
  const token = extractSessionToken(req);
  if (!token || !config.discordClientSecret) {
    sendJson(res, 401, { authenticated: false });
    return;
  }

  const payload = verifySessionToken(token, config.discordClientSecret);
  if (!payload) {
    sendJson(res, 401, { authenticated: false });
    return;
  }

  const linkedUser = await ctx.services.database
    .getLinkedUserByDiscordId(payload.sub)
    .catch(() => null);

  sendJson(res, 200, {
    authenticated: true,
    // ¿Miembro de DISCORD_ADMIN_IDS? El portal usa este flag para mostrar la
    // pestaña /admin solo a administradores (la API la vuelve a verificar).
    admin: ctx.config.adminIds.includes(payload.sub),
    user: {
      id: payload.sub,
      username: payload.username,
      displayName: payload.username,
      avatarUrl: discordAvatarUrl(payload.sub, payload.avatar),
    },
    lol: linkedUser
      ? {
          linked: true,
          riotId: `${linkedUser.gameName}#${linkedUser.tagLine}`,
          linkedAt: linkedUser.linkedAt,
        }
      : { linked: false, riotId: null, linkedAt: null },
  });
}

/**
 * `POST /api/auth/logout`: expira la cookie de sesión (y el state OAuth
 * pendiente). Es idempotente —no exige sesión previa— para que cerrar sesión
 * nunca falle; el front limpia además su respaldo de `localStorage`.
 */
export async function handleLogout(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const secure = requestIsSecure(req, ctx.config.webOrigin);
  res.setHeader(
    'Set-Cookie',
    [
      expiredCookie(SESSION_COOKIE, { secure }),
      expiredCookie(OAUTH_STATE_COOKIE, { secure }),
    ].join(', '),
  );
  logger.info('Sesión web cerrada desde el portal');
  sendJson(res, 200, { ok: true });
}
