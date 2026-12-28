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

function geminiConfig(sobrescrituras: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...baseEnv, GEMINI_API_KEY: 'aiza-test-key', ...sobrescrituras } as NodeJS.ProcessEnv;
}

function stubCloudinaryEnv(): void {
  vi.stubEnv('CLOUDINARY_CLOUD_NAME', 'ligoleyen-test');
  vi.stubEnv('CLOUDINARY_API_KEY', 'test-api-key');
  vi.stubEnv('CLOUDINARY_API_SECRET', 'test-api-secret');
}

/**
 * Anula las credenciales CLOUDINARY_* del entorno local (el `.env` real puede
 * traerlas) para que el test sea hermético: sin credenciales el pipeline debe
 * degradar a `attachment` con el log "[banner] cloudinary no configurado".
 */
function stubCloudinaryEnvVacio(): void {
  vi.stubEnv('CLOUDINARY_CLOUD_NAME', '');
  vi.stubEnv('CLOUDINARY_API_KEY', '');
  vi.stubEnv('CLOUDINARY_API_SECRET', '');
}

function respuestaImagenGemini(): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        { content: { parts: [{ inlineData: { mimeType: 'image/png', data: GEMINI_IMAGE_BASE64 } }] } },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function respuestaCloudinary(secureUrl: string, publicId: string): Response {
  return new Response(JSON.stringify({ secure_url: secureUrl, public_id: publicId }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function crearAlmacenFalso(
  inicial: Record<string, { secureUrl: string; publicId: string }> = {},
) {
  const guardados: Array<{ bannerHash: string; secureUrl: string; publicId: string }> = [];
  return {
    guardados,
    async getEventBannerByHash(bannerHash: string) {
      return inicial[bannerHash] ?? null;
    },
    async saveEventBanner(entrada: {
      bannerHash: string;
      secureUrl: string;
      publicId: string;
    }) {
      guardados.push(entrada);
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
  it('sin GEMINI_API_KEY: kind none, log "[banner] omitido" y cero llamadas de red', async () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    const resultado = await getOrCreateEventBanner(config, { title: 'Clash de amigos' }, null);
    expect(resultado).toEqual({ kind: 'none' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleInfo).toHaveBeenCalledWith('[banner] omitido: falta GEMINI_API_KEY');
  });

  it('Gemini con 403 (cuota): kind none y log "[banner] gemini falló: 403 ..."', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockResolvedValueOnce(new Response('quota exceeded', { status: 403 }));
    const resultado = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(resultado).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini falló: 403'),
    );
  });

  it('Gemini con 429 (rate limit): kind none y log de diagnóstico', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockResolvedValueOnce(new Response('rate limited', { status: 429 }));
    const resultado = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(resultado).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini falló: 429'),
    );
  });

  it('Gemini timeout (>12s): kind none y log "timeout"', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }),
    );
    const resultado = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(resultado).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini falló: timeout'),
    );
  });

  it('pipeline completo: sube a Cloudinary, cachéa la URL y loguea "[banner] listo"', async () => {
    const config = loadConfig(geminiConfig());
    stubCloudinaryEnv();
    fetchMock
      .mockResolvedValueOnce(respuestaImagenGemini())
      .mockResolvedValueOnce(
        respuestaCloudinary('https://res.cloudinary.com/x/a.png', 'ligoleyen/events/a'),
      );
    const almacen = crearAlmacenFalso();

    const resultado = await getOrCreateEventBanner(config, { title: 'Clash de amigos' }, almacen);
    expect(resultado).toEqual({
      kind: 'url',
      secureUrl: 'https://res.cloudinary.com/x/a.png',
      publicId: 'ligoleyen/events/a',
      fromCache: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consoleInfo).toHaveBeenCalledWith('[banner] listo: https://res.cloudinary.com/x/a.png');
    // Solo se persiste la URL/public_id (nunca el binario).
    expect(almacen.guardados).toHaveLength(1);
    expect(almacen.guardados[0]?.bannerHash).toBe(
      computeBannerHash(Buffer.from(GEMINI_IMAGE_BASE64, 'base64')),
    );
    expect(JSON.stringify(almacen.guardados[0])).not.toContain(GEMINI_IMAGE_BASE64);
  });

  it('acierto de caché: no llama a Cloudinary y reutiliza la URL (fromCache)', async () => {
    const config = loadConfig(geminiConfig());
    stubCloudinaryEnv();
    const imagenGenerada = Buffer.from(GEMINI_IMAGE_BASE64, 'base64');
    const almacen = crearAlmacenFalso({
      [computeBannerHash(imagenGenerada)]: {
        secureUrl: 'https://res.cloudinary.com/x/cached.png',
        publicId: 'p/cached',
      },
    });

    // Gemini genera la imagen; la caché (misma hash) evita la subida.
    fetchMock.mockResolvedValueOnce(respuestaImagenGemini());
    const resultado = await getOrCreateEventBanner(config, { title: 'Clash' }, almacen);
    expect(resultado).toEqual({
      kind: 'url',
      secureUrl: 'https://res.cloudinary.com/x/cached.png',
      publicId: 'p/cached',
      fromCache: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consoleInfo).toHaveBeenCalledWith('[banner] listo: https://res.cloudinary.com/x/cached.png');
    expect(almacen.guardados).toHaveLength(0);
  });

  it('Gemini OK sin credenciales de Cloudinary: fallback "attachment" + log informativo', async () => {
    const config = loadConfig(geminiConfig());
    // Hermetismo: el .env local puede traer CLOUDINARY_* reales; se anulan.
    stubCloudinaryEnvVacio();
    fetchMock.mockResolvedValueOnce(respuestaImagenGemini());

    const resultado = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(resultado.kind).toBe('attachment');
    if (resultado.kind === 'attachment') {
      expect(Buffer.isBuffer(resultado.buffer)).toBe(true);
      expect(resultado.buffer.toString('utf8')).toBe('foto-png');
    }
    expect(consoleInfo).toHaveBeenCalledWith(
      expect.stringContaining('[banner] cloudinary no configurado'),
    );
  });

  it('Gemini OK con Cloudinary 500: fallback "attachment" + log "[banner] subida a cloudinary falló"', async () => {
    const config = loadConfig(geminiConfig());
    stubCloudinaryEnv();
    fetchMock
      .mockResolvedValueOnce(respuestaImagenGemini())
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));

    const resultado = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(resultado.kind).toBe('attachment');
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] subida a cloudinary falló: HTTP 500'),
    );
  });

  it('Gemini sin imagen (solo texto): kind none y log "[banner] gemini falló"', async () => {
    const config = loadConfig(geminiConfig());
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'sin imagen' }] } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const resultado = await getOrCreateEventBanner(config, { title: 'Clash' }, null);
    expect(resultado).toEqual({ kind: 'none' });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('[banner] gemini falló:'),
    );
  });
});
