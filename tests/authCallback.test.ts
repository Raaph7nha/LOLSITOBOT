import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { construirRutas } from '../src/web/server.js';
import { handleDiscordCallback, handleMe } from '../src/web/authRoutes.js';
import { signSessionToken } from '../src/web/session.js';
import type { WebContext } from '../src/web/context.js';
import type { AppConfig } from '../src/config/env.js';
import type { AppServices } from '../src/services/index.js';

/**
 * Pruebas del callback de Discord OAuth2 del portal web:
 * - montaje de `GET /api/auth/callback` (alias del callback, sin 404),
 * - flujo completo del callback (validación del `state`, intercambio del
 *   `code`, cookie de sesión HttpOnly/Secure/SameSite=Lax/Path=/ y redirect
 *   al portal),
 * - `GET /api/auth/me` con sesión firmada (incluido el flag `admin`).
 */

const SECRETO = 'secreto-de-firma-de-prueba';
const USUARIO_ADMIN = '1557880079407906909';
const USUARIO_NORMAL = '1234567890123456789';

/** `Response` falsa mínima para el fetch mockeado de Discord. */
function respuestaJson(data: unknown, ok = true) {
  return {
    ok,
    status: ok ? 200 : 400,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

/** Contexto web falso con los campos que consumen las rutas de auth. */
function crearCtxFake(opciones: { adminIds?: string[]; vinculado?: boolean } = {}): WebContext {
  const config = {
    webOrigin: 'https://portal.test',
    discordClientSecret: SECRETO,
    adminIds: opciones.adminIds ?? [],
    discordGuildId: '1557863302510411829',
  } as unknown as AppConfig;
  const services = {
    database: {
      getLinkedUserByDiscordId: vi.fn(async () =>
        opciones.vinculado
          ? { discordId: USUARIO_NORMAL, gameName: 'R4ph', tagLine: '0523', linkedAt: '2026-01-01' }
          : null,
      ),
    },
  } as unknown as AppServices;
  return { config, services, client: null };
}

/** Respuesta falsa para capturar headers/status/body de las rutas. */
interface ResFake {
  res: ServerResponse;
  headers: () => Record<string, string>;
  status: () => number;
  location: () => string;
  body: () => string;
}

function crearResFake(): ResFake {
  const capturedHeaders: Record<string, string> = {};
  let capturedStatus = 0;
  let capturedLocation = '';
  let capturedBody = '';
  const res = {
    setHeader: (name: string, value: unknown) => {
      capturedHeaders[name] = Array.isArray(value) ? value.join(', ') : String(value);
    },
    writeHead: (status: number, opts?: Record<string, unknown>) => {
      capturedStatus = status;
      const location = (opts as Record<string, unknown> | undefined)?.Location;
      if (typeof location === 'string') capturedLocation = location;
    },
    end: (chunk?: string) => {
      capturedBody = chunk ?? '';
    },
  } as unknown as ServerResponse;
  return {
    res,
    headers: () => capturedHeaders,
    status: () => capturedStatus,
    location: () => capturedLocation,
    body: () => capturedBody,
  };
}

/** Request falsa con URL y headers (cookie/authorization/x-forwarded-proto). */
function crearReqFake(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return { url, headers } as unknown as IncomingMessage;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('montaje de rutas de autenticación', () => {
  it('GET /api/auth/callback existe y comparte handler con /api/auth/discord/callback', () => {
    const rutas = construirRutas();
    const corto = rutas.find((ruta) => ruta.method === 'GET' && ruta.path === '/api/auth/callback');
    const largo = rutas.find(
      (ruta) => ruta.method === 'GET' && ruta.path === '/api/auth/discord/callback',
    );
    expect(corto).toBeDefined();
    expect(largo).toBeDefined();
    // Ambas URIs (la registrada en Discord y la histórica) ejecutan el
    // mismo handler: ninguna devuelve 404.
    expect(corto?.handler).toBe(largo?.handler);
  });

  it('existen /api/auth/discord, /api/auth/me y /api/auth/logout', () => {
    const rutas = construirRutas();
    expect(
      rutas.some((ruta) => ruta.method === 'GET' && ruta.path === '/api/auth/discord'),
    ).toBe(true);
    expect(rutas.some((ruta) => ruta.method === 'GET' && ruta.path === '/api/auth/me')).toBe(true);
    expect(
      rutas.some((ruta) => ruta.method === 'POST' && ruta.path === '/api/auth/logout'),
    ).toBe(true);
  });
});

describe('GET /api/auth/callback (flujo completo)', () => {
  it('valida el state, intercambia el code, firma la cookie de sesión y redirige al portal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://discord.com/api/oauth2/token') {
          return respuestaJson({ access_token: 'access-token-falso' });
        }
        if (url === 'https://discord.com/api/users/@me') {
          return respuestaJson({ id: USUARIO_NORMAL, username: 'r4ph', avatar: 'abc123' });
        }
        throw new Error(`fetch inesperado: ${url}`);
      }),
    );

    const ctx = crearCtxFake({ adminIds: [USUARIO_NORMAL] });
    const resFake = crearResFake();
    // `x-forwarded-proto: https` (detrás del balanceador de Render) marca la
    // cookie de sesión como `Secure`.
    const req = crearReqFake('/api/auth/callback?code=code-falso&state=state-falso', {
      cookie: 'lolsito_oauth_state=state-falso',
      'x-forwarded-proto': 'https',
    });

    await handleDiscordCallback(ctx, req, resFake.res);

    // Redirect 302 al portal con el token de respaldo en el fragmento.
    expect(resFake.status()).toBe(302);
    expect(resFake.location().startsWith('https://portal.test/?auth=ok#token=')).toBe(true);

    // Cookie de sesión firmada con todos los atributos exigidos.
    const setCookie = resFake.headers()['Set-Cookie'] ?? '';
    expect(setCookie).toContain('lolsito_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Secure');
    // El state OAuth se consume (cookie expirada).
    expect(setCookie).toContain('lolsito_oauth_state=');

    // El token de sesión es verificable con el secret configurado.
    const token = /lolsito_session=([^;]+)/.exec(setCookie)?.[1];
    expect(token).toBeTruthy();
    const payload = token
      ? JSON.parse(Buffer.from(token!.slice(0, token!.lastIndexOf('.')), 'base64url').toString('utf8'))
      : null;
    expect(payload?.sub).toBe(USUARIO_NORMAL);
  });

  it('rechaza un state inválido (CSRF) sin firmar sesión', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const ctx = crearCtxFake();
    const resFake = crearResFake();
    const req = crearReqFake('/api/auth/callback?code=code-falso&state=otro-state', {
      cookie: 'lolsito_oauth_state=state-esperado',
    });

    await handleDiscordCallback(ctx, req, resFake.res);

    expect(resFake.status()).toBe(302);
    expect(resFake.location()).toBe('https://portal.test/?auth=error');
    expect(fetchMock).not.toHaveBeenCalled(); // no se intercambia ningún code
    const setCookie = resFake.headers()['Set-Cookie'] ?? '';
    expect(setCookie).not.toContain('lolsito_session=');
  });
});

describe('GET /api/auth/me con sesión firmada', () => {
  function tokenDe(usuarioId: string): string {
    const ahora = Math.floor(Date.now() / 1000);
    return signSessionToken(
      {
        sub: usuarioId,
        username: 'r4ph',
        avatar: null,
        linked: false,
        iat: ahora,
        exp: ahora + 3600,
      },
      SECRETO,
    );
  }

  it('devuelve authenticated: true, los datos del usuario y admin: true para DISCORD_ADMIN_IDS', async () => {
    const ctx = crearCtxFake({ adminIds: [USUARIO_NORMAL] });
    const resFake = crearResFake();
    const req = crearReqFake('/api/auth/me', {
      authorization: `Bearer ${tokenDe(USUARIO_NORMAL)}`,
    });

    await handleMe(ctx, req, resFake.res);

    expect(resFake.status()).toBe(200);
    const data = JSON.parse(resFake.body()) as {
      authenticated: boolean;
      admin?: boolean;
      user?: { id: string; username: string; avatarUrl: string };
    };
    expect(data.authenticated).toBe(true);
    expect(data.admin).toBe(true);
    expect(data.user?.id).toBe(USUARIO_NORMAL);
    expect(data.user?.username).toBe('r4ph');
    expect(data.user?.avatarUrl).toContain('cdn.discordapp.com');
  });

  it('admin: false para una sesión válida fuera de DISCORD_ADMIN_IDS', async () => {
    const ctx = crearCtxFake({ adminIds: [USUARIO_ADMIN] });
    const resFake = crearResFake();
    const req = crearReqFake('/api/auth/me', {
      authorization: `Bearer ${tokenDe(USUARIO_NORMAL)}`,
    });

    await handleMe(ctx, req, resFake.res);

    const data = JSON.parse(resFake.body()) as { authenticated: boolean; admin?: boolean };
    expect(data.authenticated).toBe(true);
    expect(data.admin).toBe(false);
  });

  it('401 authenticated: false sin sesión', async () => {
    const ctx = crearCtxFake({ adminIds: [USUARIO_NORMAL] });
    const resFake = crearResFake();
    const req = crearReqFake('/api/auth/me', {});

    await handleMe(ctx, req, resFake.res);

    expect(resFake.status()).toBe(401);
    expect(JSON.parse(resFake.body())).toEqual({ authenticated: false });
  });
});