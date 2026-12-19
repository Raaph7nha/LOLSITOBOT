import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { computeBannerHash } from '../src/services/cloudinaryService.js';
import { getOrCreateEventBanner } from '../src/services/eventBannerService.js';

const baseEnv = {
  DISCORD_TOKEN: 'token-de-prueba',
  DISCORD_CLIENT_ID: '111111111111111111',
  DISCORD_GUILD_ID: '222222222222222222',
  DISCORD_CHANNEL_ID: '333333333333333333',
  RIOT_API_KEY: 'rgapi-test',
  DATABASE_URL: 'postgresql://usuario:clave@localhost:5432/lolbot',
};

/** Imagen "generada" por Gemini en los mocks (base64 de `foto-png`). */
const GEMINI_IMAGE_BASE64 = Buffer.from('foto-png', 'utf8').toString('base64');

const fetchMock = vi.fn();
let consoleInfo: MockInstance;
let consoleWarn: MockInstance;

function geminiConfig(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...baseEnv, GEMINI_API_KEY: 'aiza-test-key', ...overrides } as NodeJS.ProcessEnv;
}

function stubCloudinaryEnv(): void {
  vi.stubEnv('CLOUDINARY_CLOUD_NAME', 'ligoleyen-test');
  vi.stubEnv('CLOUDINARY_API_KEY', 'test-api-key');
  vi.stubEnv('CLOUDINARY_API_SECRET', 'test-api-secret');
}

function geminiImageResponse(): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        { content: { parts: [{ inlineData: { mimeType: 'image/png', data: GEMINI_IMAGE_BASE64 } }] } },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function cloudinaryResponse(secureUrl: string, publicId: string): Response {
  return new Response(JSON.stringify({ secure_url: secureUrl, public_id: publicId }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeFakeStore(
  initial: Record<string, { secureUrl: string; publicId: string }> = {},
) {
  const saved: Array<{ bannerHash: string; secureUrl: string; publicId: string }> = [];
  return {
    saved,
    async getEventBannerByHash(bannerHash: string) {
      return initial[bannerHash] ?? null;
    },
    async saveEventBanner(entry: {
      bannerHash: string;
      secureUrl: string;
      publicId: string;
    }) {
      saved.push(entry);
    },
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('getOrCreateEventBanner: Gemini → Cloudinary → caché Neon', () => {
  it('sin GEMINI_API_KEY: kind none, log "[banner] skipping" y cero llamadas de red', async () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    const outcome = await getOrCreateEventBanner(config, { title: 'Clash de amigos' }, null);
    expect(outcome).toEqual({ kind: 'none' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleInfo).toHaveBeenCalledWith('[banner] skipping: missing GEMINI_API_KEY');
  });

  it('Gemini con 403 (cuota): kind none y log "[banner] gemini failed: 403 ..."', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockResolvedValueOnce(new Response('quota exceeded', { status: 403 }));
    const outcome = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(outcome).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini failed: 403'),
    );
  });

  it('Gemini con 429 (rate limit): kind none y log de diagnóstico', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockResolvedValueOnce(new Response('rate limited', { status: 429 }));
    const outcome = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(outcome).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini failed: 429'),
    );
  });

  it('Gemini timeout (>12s): kind none y log "timeout"', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }),
    );
    const outcome = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(outcome).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini failed: timeout'),
    );
  });

  it('pipeline completo: sube a Cloudinary, cachéa la URL y loguea "[banner] ready"', async () => {
    const config = loadConfig(geminiConfig());
    stubCloudinaryEnv();
    fetchMock
      .mockResolvedValueOnce(geminiImageResponse())
      .mockResolvedValueOnce(
        cloudinaryResponse('https://res.cloudinary.com/x/a.png', 'ligoleyen/events/a'),
      );
    const store = makeFakeStore();

    const outcome = await getOrCreateEventBanner(config, { title: 'Clash de amigos' }, store);
    expect(outcome).toEqual({
      kind: 'url',
      secureUrl: 'https://res.cloudinary.com/x/a.png',
      publicId: 'ligoleyen/events/a',
      fromCache: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consoleInfo).toHaveBeenCalledWith('[banner] ready: https://res.cloudinary.com/x/a.png');
    // Solo se persiste la URL/public_id (nunca el binario).
    expect(store.saved).toHaveLength(1);
    expect(store.saved[0]?.bannerHash).toBe(
      computeBannerHash(Buffer.from(GEMINI_IMAGE_BASE64, 'base64')),
    );
    expect(JSON.stringify(store.saved[0])).not.toContain(GEMINI_IMAGE_BASE64);
  });

  it('acierto de caché: no llama a Cloudinary y reutiliza la URL (fromCache)', async () => {
    const config = loadConfig(geminiConfig());
    stubCloudinaryEnv();
    const generated = Buffer.from(GEMINI_IMAGE_BASE64, 'base64');
    const store = makeFakeStore({
      [computeBannerHash(generated)]: {
        secureUrl: 'https://res.cloudinary.com/x/cached.png',
        publicId: 'p/cached',
      },
    });

    // Gemini genera la imagen; la caché (misma hash) evita la subida.
    fetchMock.mockResolvedValueOnce(geminiImageResponse());
    const outcome = await getOrCreateEventBanner(config, { title: 'Clash' }, store);
    expect(outcome).toEqual({
      kind: 'url',
      secureUrl: 'https://res.cloudinary.com/x/cached.png',
      publicId: 'p/cached',
      fromCache: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consoleInfo).toHaveBeenCalledWith('[banner] ready: https://res.cloudinary.com/x/cached.png');
    expect(store.saved).toHaveLength(0);
  });

  it('Gemini OK sin credenciales de Cloudinary: fallback "attachment" + log informativo', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockResolvedValueOnce(geminiImageResponse());

    const outcome = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(outcome.kind).toBe('attachment');
    if (outcome.kind === 'attachment') {
      expect(Buffer.isBuffer(outcome.buffer)).toBe(true);
      expect(outcome.buffer.toString('utf8')).toBe('foto-png');
    }
    expect(consoleInfo).toHaveBeenCalledWith(
      expect.stringContaining('[banner] cloudinary not configured'),
    );
  });

  it('Gemini OK con Cloudinary 500: fallback "attachment" + log "[banner] cloudinary upload failed"', async () => {
    const config = loadConfig(geminiConfig());
    stubCloudinaryEnv();
    fetchMock
      .mockResolvedValueOnce(geminiImageResponse())
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));

    const outcome = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(outcome.kind).toBe('attachment');
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] cloudinary upload failed: HTTP 500'),
    );
  });

  it('Gemini sin imagen (solo texto): kind none y log "[banner] gemini failed"', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'sin imagen' }] } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const outcome = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(outcome).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini failed:'),
    );
  });
});