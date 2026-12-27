import { describe, expect, it } from 'vitest';
import { CLASH_ROLES } from '../src/config/constants.js';
import { parseClashSlots } from '../src/db/database.js';
import { HttpError, optionalString } from '../src/web/http.js';
import {
  OAUTH_STATE_COOKIE,
  SESSION_COOKIE,
  buildCookie,
  createSessionPayload,
  discordAvatarUrl,
  expiredCookie,
  extractSessionToken,
  parseCookies,
  requestIsSecure,
  signSessionToken,
  verifySessionToken,
} from '../src/web/session.js';
import { buildClashFallbackImagePrompt } from '../src/web/clashPoster.js';

const SECRETO = 'secreto-de-prueba';

function payload(sobrescrituras: Partial<ReturnType<typeof createSessionPayload>> = {}) {
  return {
    ...createSessionPayload({ id: '1557880079407906909', username: 'rafa', avatar: null }, true),
    ...sobrescrituras,
  };
}

describe('sesiones HMAC-SHA256 del portal web', () => {
  it('firma y verifica un token de sesión válido', () => {
    const token = signSessionToken(payload(), SECRETO);
    const verificado = verifySessionToken(token, SECRETO);
    expect(verificado).not.toBeNull();
    expect(verificado?.sub).toBe('1557880079407906909');
    expect(verificado?.username).toBe('rafa');
    expect(verificado?.linked).toBe(true);
  });

  it('rechaza tokens alterados (firma o payload)', () => {
    const token = signSessionToken(payload(), SECRETO);
    const [body, signature] = token.split('.');
    expect(verifySessionToken(`${body}.x${signature}`, SECRETO)).toBeNull();

    const tokenFalso = signSessionToken(payload({ linked: false }), 'otro-secreto');
    expect(verifySessionToken(tokenFalso, SECRETO)).toBeNull();
  });

  it('rechaza tokens expirados', () => {
    const expired = signSessionToken(
      payload({ exp: Math.floor(Date.now() / 1000) - 10 }),
      SECRETO,
    );
    expect(verifySessionToken(expired, SECRETO)).toBeNull();
  });

  it('rechaza basura y tokens sin estructura', () => {
    expect(verifySessionToken('', SECRETO)).toBeNull();
    expect(verifySessionToken('sin-puntos', SECRETO)).toBeNull();
    expect(verifySessionToken('bm90LWpzb24.anhm', SECRETO)).toBeNull();
  });
});

describe('cookies del portal web', () => {
  it('parsea cookies URL-decodificadas', () => {
    const cookies = parseCookies(`${SESSION_COOKIE}=abc; ${OAUTH_STATE_COOKIE}=xyz%201`);
    expect(cookies[SESSION_COOKIE]).toBe('abc');
    expect(cookies[OAUTH_STATE_COOKIE]).toBe('xyz 1');
    expect(parseCookies(undefined)).toEqual({});
  });

  it('construye cookies HttpOnly SameSite=Lax con expiración y Secure opcionales', () => {
    const cookie = buildCookie(SESSION_COOKIE, 'valor', { maxAgeSeconds: 60, secure: true });
    expect(cookie).toContain(`${SESSION_COOKIE}=valor`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Max-Age=60');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('Path=/');
  });

  it('expiredCookie mata la cookie con Max-Age=0', () => {
    expect(expiredCookie(OAUTH_STATE_COOKIE)).toContain('Max-Age=0');
  });
});

describe('avatars de Discord', () => {
  it('usa el CDN cuando hay hash de avatar', () => {
    expect(discordAvatarUrl('123', 'abc')).toBe('https://cdn.discordapp.com/avatars/123/abc.png');
  });

  it('cae al embed determinista sin hash (BigInt para snowflakes)', () => {
    const url = discordAvatarUrl('1557880079407906909', null);
    expect(url).toMatch(/^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/);
  });
});

describe('estandartes de clash_rosters', () => {
  it('parseClashSlots devuelve siempre las 5 claves', () => {
    const slots = parseClashSlots(null);
    expect(Object.keys(slots).sort()).toEqual([...CLASH_ROLES].sort());
    expect(slots.TOP).toBeNull();
  });

  it('parseClashSlots conserva estandartes válidos e ignora basura', () => {
    const slots = parseClashSlots({
      TOP: {
        discordId: '111',
        riotId: 'Rafa#LA1',
        tier: 'GOLD',
        rank: 'Oro II · 45 LP',
        championName: 'Aatrox',
        confirmedAt: '2026-12-20T00:00:00.000Z',
      },
      JUNGLE: 'no-es-un-objeto',
      MIDDLE: { discordId: '' },
      BOTTOM: null,
      UTILITY: { discordId: 222 },
    });
    expect(slots.TOP?.discordId).toBe('111');
    expect(slots.TOP?.championName).toBe('Aatrox');
    expect(slots.JUNGLE).toBeNull();
    expect(slots.MIDDLE).toBeNull();
    expect(slots.BOTTOM).toBeNull();
    expect(slots.UTILITY).toBeNull();
  });
});

describe('helpers HTTP del portal', () => {
  it('optionalString trimnea y devuelve null si no es string', () => {
    expect(optionalString({ role: ' top ' }, 'role')).toBe('top');
    expect(optionalString({ role: '   ' }, 'role')).toBeNull();
    expect(optionalString({ role: 42 }, 'role')).toBeNull();
    expect(optionalString({}, 'role')).toBeNull();
  });

  it('HttpError conserva status y code', () => {
    const error = new HttpError(409, 'slot_taken', 'ocupado');
    expect(error.status).toBe(409);
    expect(error.code).toBe('slot_taken');
    expect(error.message).toBe('ocupado');
  });
});

describe('token de sesión: cookie o Authorization Bearer', () => {
  const fakeRequest = (headers: Record<string, string | undefined>) =>
    ({ headers } as unknown as Parameters<typeof extractSessionToken>[0]);

  it('prefiere la cookie HttpOnly sobre el header', () => {
    const req = fakeRequest({
      cookie: `${SESSION_COOKIE}=de-la-cookie`,
      authorization: 'Bearer de-la-header',
    });
    expect(extractSessionToken(req)).toBe('de-la-cookie');
  });

  it('cae al header Authorization: Bearer cuando no hay cookie', () => {
    expect(extractSessionToken(fakeRequest({ authorization: 'Bearer abc.def' }))).toBe('abc.def');
  });

  it('acepta Bearer en minúsculas y con espacios extra', () => {
    expect(extractSessionToken(fakeRequest({ authorization: 'bearer   abc.def ' }))).toBe('abc.def');
  });

  it('rechaza otros esquemas y headers ausentes', () => {
    expect(extractSessionToken(fakeRequest({ authorization: 'Basic abc' }))).toBeNull();
    expect(extractSessionToken(fakeRequest({}))).toBeNull();
  });
});

describe('HTTPS detrás del proxy de Render (trust proxy = 1)', () => {
  const fakeRequest = (headers: Record<string, string | undefined>) =>
    ({ headers } as unknown as Parameters<typeof requestIsSecure>[0]);

  it('X-Forwarded-Proto https marca Secure aunque WEB_ORIGIN sea local', () => {
    expect(
      requestIsSecure(fakeRequest({ 'x-forwarded-proto': 'https' }), 'http://localhost:5173'),
    ).toBe(true);
  });

  it('sin proxy se usa el esquema de WEB_ORIGIN', () => {
    expect(requestIsSecure(fakeRequest({}), 'https://lolsitobot.onrender.com')).toBe(true);
    expect(requestIsSecure(fakeRequest({}), 'http://localhost:5173')).toBe(false);
  });

  it('manda el PRIMER salto de X-Forwarded-Proto', () => {
    expect(
      requestIsSecure(fakeRequest({ 'x-forwarded-proto': 'https, http' }), 'http://localhost:5173'),
    ).toBe(true);
    expect(
      requestIsSecure(fakeRequest({ 'x-forwarded-proto': 'http, https' }), 'https://x.app'),
    ).toBe(false);
  });
});

describe('prompt de respaldo del póster Clash', () => {
  it('incluye los campeones elegidos y la regla de no texto', () => {
    const prompt = buildClashFallbackImagePrompt(['Aatrox', 'Lee Sin']);
    expect(prompt).toContain('Aatrox');
    expect(prompt).toContain('Lee Sin');
    expect(prompt.toLowerCase()).toContain('no text');
  });

  it('sin campeones usa una escuadra genérica', () => {
    const prompt = buildClashFallbackImagePrompt([]);
    expect(prompt).toContain('five champions');
  });
});