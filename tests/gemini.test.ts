import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import {
  buildEventBannerPrompt,
  generateEventBanner,
  generateEventCopy,
  isGeminiEnabled,
} from '../src/services/geminiService.js';
import { logger } from '../src/utils/logger.js';

const baseEnv = {
  DISCORD_TOKEN: 'token-de-prueba',
  DISCORD_CLIENT_ID: '111111111111111111',
  DISCORD_GUILD_ID: '222222222222222222',
  DISCORD_CHANNEL_ID: '333333333333333333',
  RIOT_API_KEY: 'rgapi-test',
  DATABASE_URL: 'postgresql://usuario:clave@localhost:5432/lolbot',
};

function geminiEnv(sobrescrituras: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...baseEnv, GEMINI_API_KEY: 'aiza-test-key', ...sobrescrituras } as NodeJS.ProcessEnv;
}

const fetchMock = vi.fn();

function respuestaJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  vi.spyOn(logger, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('loadConfig: Google AI Studio (Gemini)', () => {
  it('sin GEMINI_API_KEY: IA desactivada y modelos por defecto', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    expect(config.geminiApiKey).toBeNull();
    expect(config.geminiTextModel).toBe('gemini-3.5-flash-lite');
    expect(config.geminiImageModel).toBe('gemini-2.5-flash-image');
    expect(isGeminiEnabled(config)).toBe(false);
  });

  it('trata GEMINI_API_KEY vacío o con espacios como no definido', () => {
    const config = loadConfig({ ...baseEnv, GEMINI_API_KEY: '   ' } as NodeJS.ProcessEnv);
    expect(config.geminiApiKey).toBeNull();
    expect(isGeminiEnabled(config)).toBe(false);
  });

  it('expone la API key y modelos personalizados', () => {
    const config = loadConfig(
      geminiEnv({
        GEMINI_TEXT_MODEL: 'gemini-test-text',
        GEMINI_IMAGE_MODEL: 'gemini-test-image',
      }),
    );
    expect(config.geminiApiKey).toBe('aiza-test-key');
    expect(config.geminiTextModel).toBe('gemini-test-text');
    expect(config.geminiImageModel).toBe('gemini-test-image');
    expect(isGeminiEnabled(config)).toBe(true);
  });
});

describe('generateEventBanner', () => {
  it('sin API key no llama a la red y devuelve null', async () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    await expect(generateEventBanner(config, 'prompt')).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('extrae la imagen inlineData de generateContent', async () => {
    fetchMock.mockResolvedValueOnce(
      respuestaJson({
        candidates: [
          {
            content: {
              parts: [
                { text: 'Aquí tienes el banner' },
                { inlineData: { mimeType: 'image/png', data: 'ZmFrby1wbmc=' } },
              ],
            },
          },
        ],
      }),
    );
    const config = loadConfig(geminiEnv());
    await expect(generateEventBanner(config, 'prompt')).resolves.toEqual({
      base64: 'ZmFrby1wbmc=',
      mimeType: 'image/png',
    });
    const url = String(fetchMock.mock.calls[0]?.[0] ?? '');
    expect(url).toContain('generativelanguage.googleapis.com');
    expect(url).toContain('gemini-2.5-flash-image:generateContent');
  });

  it('con 403 (cuota/billing) devuelve null sin lanzar y loguea WARN', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"message":"quota"}}', { status: 403 }));
    const config = loadConfig(geminiEnv());
    await expect(generateEventBanner(config, 'prompt')).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('con 429 (rate limit) devuelve null sin lanzar', async () => {
    fetchMock.mockResolvedValueOnce(new Response('rate limited', { status: 429 }));
    const config = loadConfig(geminiEnv());
    await expect(generateEventBanner(config, 'prompt')).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('reintenta sin imageConfig si la API responde 400', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('bad request', { status: 400 }))
      .mockResolvedValueOnce(
        respuestaJson({
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAA=' } }] } },
          ],
        }),
      );
    const config = loadConfig(geminiEnv());
    await expect(generateEventBanner(config, 'prompt')).resolves.toEqual({
      base64: 'AAA=',
      mimeType: 'image/png',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('si la respuesta no trae inlineData devuelve null con WARN', async () => {
    fetchMock.mockResolvedValueOnce(
      respuestaJson({ candidates: [{ content: { parts: [{ text: 'sin imagen' }] } }] }),
    );
    const config = loadConfig(geminiEnv());
    await expect(generateEventBanner(config, 'prompt')).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('el prompt exige banner horizontal y prohíbe texto incrustado', () => {
    const prompt = buildEventBannerPrompt('Noche de ARAM', 'Solo por diversión');
    expect(prompt).toContain('horizontal');
    expect(prompt).toContain('no text');
    expect(prompt).toContain('Noche de ARAM');
    expect(prompt).toContain('Solo por diversión');
  });
});

describe('generateEventCopy', () => {
  it('sin API key no llama a la red y devuelve null', async () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    await expect(
      generateEventCopy(config, { title: 'ARAM', kindLabel: 'evento' }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('devuelve el texto generado recortado y sin espacios sobrantes', async () => {
    fetchMock.mockResolvedValueOnce(
      respuestaJson({
        candidates: [{ content: { parts: [{ text: '  ¡La grieta tiembla!  ' }] } }],
      }),
    );
    const config = loadConfig(geminiEnv());
    const texto = await generateEventCopy(config, {
      title: 'Noche de ARAM',
      kindLabel: 'evento personalizado',
      startsAtLabel: '20/12/2026 21:00',
    });
    expect(texto).toBe('¡La grieta tiembla!');
  });

  it('limita el texto a 500 caracteres', async () => {
    fetchMock.mockResolvedValueOnce(
      respuestaJson({
        candidates: [{ content: { parts: [{ text: 'x'.repeat(600) }] } }],
      }),
    );
    const config = loadConfig(geminiEnv());
    const texto = await generateEventCopy(config, { title: 'T', kindLabel: 'evento' });
    expect(texto).not.toBeNull();
    expect(texto?.length).toBe(500);
  });

  it('con 403 devuelve null sin lanzar (el evento sigue su flujo)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('forbidden', { status: 403 }));
    const config = loadConfig(geminiEnv());
    await expect(
      generateEventCopy(config, { title: 'ARAM', kindLabel: 'evento' }),
    ).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });
});