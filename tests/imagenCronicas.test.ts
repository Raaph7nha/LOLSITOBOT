import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import {
  ANTI_TEXT_RULE,
  IMAGE_PROMPT_CLOSING,
  buildFallbackImagePrompt,
  buildRoastStructuredPrompt,
  buildValorantChronicleImagePrompt,
  contarPalabrasImagenPrompt,
  esImagePromptEnRango,
  generateValorantChronicleImagePrompt,
} from '../src/services/geminiService.js';
import {
  CF_FALLBACK_IMAGE_MODEL,
  PHOENIX_NEGATIVE_PROMPT,
  buildRoastImagePrompt,
  esBufferImagenValida,
  generateWithCloudflare,
  readCloudflareImageConfig,
  type CloudflareImageConfig,
} from '../src/services/roastImageService.js';
import { renderValorantChronicleImage } from '../src/services/valorant/valorantChronicleImageService.js';
import { construirPromptCronicaLoL } from '../src/services/imagePromptBuilder.js';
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

/** Texto de `palabras` palabras separadas por un espacio (para pruebas de rango). */
function generarTexto(palabras: number): string {
  return Array.from({ length: palabras }, (_, index) => `palabra${index}`).join(' ');
}

/** Buffer PNG ficticio válido (bytes mágicos + tamaño mínimo). */
function pngFicticio(): Buffer {
  const buffer = Buffer.alloc(2048);
  buffer[0] = 0x89;
  buffer[1] = 0x50;
  buffer[2] = 0x4e;
  buffer[3] = 0x47;
  return buffer;
}

function respuestaPng(): Response {
  return new Response(pngFicticio(), { headers: { 'Content-Type': 'image/png' } });
}

function respuestaJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Valores originales de las variables de Cloudflare (por si `.env` las define). */
const envCloudflareOriginal = {
  CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  CLOUDFLARE_IMAGE_MODEL: process.env.CLOUDFLARE_IMAGE_MODEL,
};

function restaurarEnvCloudflare(): void {
  for (const [clave, valor] of Object.entries(envCloudflareOriginal)) {
    if (valor === undefined) delete process.env[clave];
    else process.env[clave] = valor;
  }
}

afterEach(() => {
  restaurarEnvCloudflare();
});

// ── Validación del buffer generado (guardrail de cuadros vacíos) ────────────

describe('esBufferImagenValida', () => {
  it('acepta buffers PNG con bytes mágicos y tamaño mínimo', () => {
    expect(esBufferImagenValida(pngFicticio())).toBe(true);
  });

  it('acepta buffers JPEG (FF D8 FF)', () => {
    const jpeg = Buffer.alloc(2048);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg[2] = 0xff;
    expect(esBufferImagenValida(jpeg)).toBe(true);
  });

  it('rechaza null, buffers demasiado pequeños y contenido que no es imagen', () => {
    expect(esBufferImagenValida(null)).toBe(false);
    const pequeno = Buffer.alloc(10);
    pequeno[0] = 0x89;
    pequeno[1] = 0x50;
    pequeno[2] = 0x4e;
    pequeno[3] = 0x47;
    expect(esBufferImagenValida(pequeno)).toBe(false);
    const html = Buffer.from('<html>error</html>'.padEnd(2048, '.'));
    expect(esBufferImagenValida(html)).toBe(false);
  });
});

// ── Cadena de modelos de Cloudflare Workers AI ──────────────────────────────

describe('readCloudflareImageConfig', () => {
  it('usa flux-2-dev por defecto, respeta CLOUDFLARE_IMAGE_MODEL y exige cuenta+token', () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = ' cuenta ';
    process.env.CLOUDFLARE_API_TOKEN = ' token ';
    delete process.env.CLOUDFLARE_IMAGE_MODEL;
    expect(readCloudflareImageConfig()).toEqual({
      accountId: 'cuenta',
      apiToken: 'token',
      model: '@cf/black-forest-labs/flux-2-dev',
    });

    process.env.CLOUDFLARE_IMAGE_MODEL = '@cf/mi/modelo-personalizado';
    expect(readCloudflareImageConfig()?.model).toBe('@cf/mi/modelo-personalizado');

    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    expect(readCloudflareImageConfig()).toBeNull();
  });
});

describe('generateWithCloudflare: flux-2-dev principal + phoenix-1.0 de fallback', () => {
  const fetchMock = vi.fn();
  const config: CloudflareImageConfig = {
    accountId: 'cuenta',
    apiToken: 'token',
    model: '@cf/black-forest-labs/flux-2-dev',
  };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('usa flux-2-dev por defecto con el body { prompt, steps: 4 }', async () => {
    fetchMock.mockResolvedValueOnce(respuestaPng());
    const buffer = await generateWithCloudflare(config, 'un prompt de prueba');
    expect(buffer).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('ai/run/@cf/black-forest-labs/flux-2-dev');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.prompt).toBe('un prompt de prueba');
    expect(body.steps).toBe(4);
  });

  it('acepta respuestas JSON con la imagen en base64', async () => {
    fetchMock.mockResolvedValueOnce(
      respuestaJson({ result: { image: pngFicticio().toString('base64') } }),
    );
    const buffer = await generateWithCloudflare(config, 'prompt');
    expect(buffer).not.toBeNull();
  });

  it('cae al fallback phoenix-1.0 con el negative_prompt exacto cuando el principal falla', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('cuota agotada', { status: 402 }))
      .mockResolvedValueOnce(respuestaPng());

    const buffer = await generateWithCloudflare(config, 'prompt');
    expect(buffer).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [urlFallback, initFallback] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(urlFallback).toContain(`ai/run/${CF_FALLBACK_IMAGE_MODEL}`);
    expect(CF_FALLBACK_IMAGE_MODEL).toBe('@cf/leonardo/phoenix-1.0');
    const body = JSON.parse(String(initFallback.body)) as Record<string, unknown>;
    expect(body.negative_prompt).toBe(PHOENIX_NEGATIVE_PROMPT);
    expect(PHOENIX_NEGATIVE_PROMPT).toBe(
      'text, typography, letters, words, watermark, signature, logo, brand name, HUD, scoreboard, UI overlay, blurry, deformed, extra limbs',
    );
  });

  it('un buffer inválido del modelo principal (200 con basura) dispara el fallback', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(Buffer.alloc(10), { headers: { 'Content-Type': 'image/png' } }))
      .mockResolvedValueOnce(respuestaPng());

    const buffer = await generateWithCloudflare(config, 'prompt');
    expect(buffer).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('devuelve null y loguea el error cuando AMBOS modelos fallan', async () => {
    fetchMock.mockResolvedValue(new Response('cuota agotada', { status: 402 }));
    const buffer = await generateWithCloudflare(config, 'prompt');
    expect(buffer).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const ultimoError = vi.mocked(console.error).mock.calls.at(-1)?.[0];
    expect(String(ultimoError)).toContain('ambos modelos');
  });

  it('envía negative_prompt a phoenix incluso cuando CLOUDFLARE_IMAGE_MODEL lo define como principal', async () => {
    fetchMock.mockResolvedValueOnce(respuestaPng());
    const buffer = await generateWithCloudflare({ ...config, model: CF_FALLBACK_IMAGE_MODEL }, 'prompt');
    expect(buffer).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.negative_prompt).toBe(PHOENIX_NEGATIVE_PROMPT);
    expect(body.steps).toBeUndefined();
  });
});

// ── Dirección de arte con Gemini (solo texto) ───────────────────────────────

describe('buildRoastStructuredPrompt: dirección de arte con descripción oficial', () => {
  it('pide un imagePrompt en inglés de 35-55 palabras con la regla anti-texto y la descripción oficial', () => {
    const prompt = buildRoastStructuredPrompt({
      discordId: '123',
      championName: 'Yasuo',
      triggerType: 'carry_mvp',
      facts: 'KDA 12/2/6 en victoria',
      officialDescription: 'Yasuo is a relentless Ionian swordsman, agile and swift.',
    });
    expect(prompt).toContain('35-55 palabras');
    expect(prompt).toContain(ANTI_TEXT_RULE);
    expect(prompt).toContain(IMAGE_PROMPT_CLOSING);
    expect(prompt).toContain('Yasuo is a relentless Ionian swordsman');
    expect(prompt).toContain('flux-2-dev');
    expect(prompt).toContain('VALMANT');
    expect(prompt).toContain('nombre de juego');
    expect(prompt).toContain('nombre de mapa');
  });

  it('sin descripción oficial instruye usar el conocimiento canónico del campeón', () => {
    const prompt = buildRoastStructuredPrompt({
      discordId: '1',
      championName: 'Lux',
      triggerType: 'lose_streak',
      facts: '3 derrotas seguidas',
    });
    expect(prompt).toContain('no disponible');
    expect(prompt).toContain('Lux');
  });
});

describe('buildValorantChronicleImagePrompt', () => {
  it('pide un imagePrompt de 35-55 palabras con descripción oficial de valorant-api.com y prohibiciones', () => {
    const prompt = buildValorantChronicleImagePrompt({
      agent: 'Clove',
      officialDescription: 'Clove dandles with death and the immortal essence of the dead.',
      won: true,
    });
    expect(prompt).toContain('35-55 palabras');
    expect(prompt).toContain('Clove');
    expect(prompt).toContain('Clove dandles with death');
    expect(prompt).toContain(ANTI_TEXT_RULE);
    expect(prompt).toContain('nombre del juego');
    expect(prompt).toContain('mapas');
    expect(prompt).toContain(IMAGE_PROMPT_CLOSING);
    expect(prompt).toContain('VICTORIA');
  });

  it('ajusta la ambientación al resultado (derrota) y sin descripción oficial', () => {
    const prompt = buildValorantChronicleImagePrompt({
      agent: 'Jett',
      officialDescription: null,
      won: false,
    });
    expect(prompt).toContain('DERROTA');
    expect(prompt).toContain('no disponible');
  });
});

describe('buildFallbackImagePrompt (respaldo determinístico de LoL)', () => {
  it('se enriquece con la descripción oficial y arranca con la regla anti-texto', () => {
    const prompt = buildFallbackImagePrompt(
      'Yasuo',
      'El imperdonable. Un luchador ágil con dos hojas de acero.',
    );
    expect(prompt.startsWith(ANTI_TEXT_RULE)).toBe(true);
    expect(prompt).toContain('Yasuo');
    expect(prompt).toContain('El imperdonable');
    expect(prompt.endsWith(IMAGE_PROMPT_CLOSING)).toBe(true);
  });

  it('funciona sin descripción oficial', () => {
    const prompt = buildFallbackImagePrompt('Ahri');
    expect(prompt).toContain('Ahri');
    expect(prompt).not.toMatch(/League of Legends/i);
  });
});

describe('anti-antropomorfismo: campeones no-humanoides/elementales (Xerath, Vel\'Koz, …)', () => {
  it('buildRoastStructuredPrompt exige apariencia física literal y prohíbe los sustantivos que sesgan a Flux', () => {
    const prompt = buildRoastStructuredPrompt({
      discordId: '1',
      championName: 'Xerath',
      triggerType: 'carry_mvp',
      facts: 'KDA 9/0/4 en victoria',
      officialDescription: 'Xerath is a mage Ascended being of ancient arcana.',
    });
    // Apariencia literal + ausencia de rasgos humanos + ejemplos explícitos.
    expect(prompt).toContain('EXACTA y LITERAL');
    expect(prompt).toContain('AUSENCIA de piel, rostro y cuerpo humanos');
    expect(prompt).toContain('Xerath');
    expect(prompt).toContain("Vel'Koz");
    expect(prompt).toContain('ANTI-ANTROPOMORFISMO');
    // Sustantivos genéricos prohibidos (se citan para prohibirlos).
    expect(prompt).toContain('"mage", "warrior", "man", "humanoid"');
    // La regla de cero texto/HUD/watermarks se mantiene intacta.
    expect(prompt).toContain(ANTI_TEXT_RULE);
    expect(prompt).toContain('VALMANT');
    expect(prompt).toContain(IMAGE_PROMPT_CLOSING);
  });

  it('buildFallbackImagePrompt exige la forma literal sin piel/rostro humano', () => {
    const prompt = buildFallbackImagePrompt("Vel'Koz");
    expect(prompt).toContain('literal physical materials');
    expect(prompt).toContain('non-humanoid');
    expect(prompt).toContain('NO human skin, face or body');
    expect(prompt.startsWith(ANTI_TEXT_RULE)).toBe(true);
    expect(prompt.endsWith(IMAGE_PROMPT_CLOSING)).toBe(true);
    expect(prompt).not.toMatch(/League of Legends/i);
  });

  it('construirPromptCronicaLoL describe la forma literal del campeón', () => {
    const prompt = construirPromptCronicaLoL({ championName: 'Thresh' });
    expect(prompt).toContain('physical materials');
    expect(prompt).toContain('NO human skin, face or body');
    expect(prompt).toContain('no extra horns');
    expect(prompt.startsWith(ANTI_TEXT_RULE)).toBe(true);
  });
});

describe('buildRoastImagePrompt (prompt local de último recurso)', () => {
  it('arranca con la regla anti-texto y no nombra el juego ni mapas', () => {
    const prompt = buildRoastImagePrompt('Yasuo', true, 'KDA 12/2/6');
    expect(prompt.startsWith(ANTI_TEXT_RULE)).toBe(true);
    expect(prompt).toContain('Yasuo');
    expect(prompt).not.toMatch(/League of Legends/i);
    expect(prompt).not.toContain("Summoner's Rift");
    expect(prompt).toContain('Context: KDA 12/2/6.');
  });
});

describe('esImagePromptEnRango / contarPalabrasImagenPrompt', () => {
  it('acepta la ventana 20-80 palabras (objetivo Gemini 35-55) y rechaza fuera de rango', () => {
    expect(contarPalabrasImagenPrompt('  hola   mundo ')).toBe(2);
    expect(esImagePromptEnRango(generarTexto(35))).toBe(true);
    expect(esImagePromptEnRango(generarTexto(55))).toBe(true);
    expect(esImagePromptEnRango(generarTexto(10))).toBe(false);
    expect(esImagePromptEnRango(generarTexto(100))).toBe(false);
    expect(esImagePromptEnRango('')).toBe(false);
  });
});

// ── Generador Gemini del imagePrompt de crónica de VALORANT ─────────────────

describe('generateValorantChronicleImagePrompt (Gemini solo texto)', () => {
  const fetchMock = vi.fn();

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

  it('devuelve el texto limpio cuando está dentro de la ventana de palabras', async () => {
    const texto = generarTexto(40);
    fetchMock.mockResolvedValueOnce(
      respuestaJson({ candidates: [{ content: { parts: [{ text: `  ${texto}  ` }] } }] }),
    );
    const config = loadConfig(geminiEnv());
    const prompt = await generateValorantChronicleImagePrompt(config, {
      agent: 'Clove',
      officialDescription: 'desc',
      won: true,
    });
    expect(prompt).toBe(texto);
    const url = String(fetchMock.mock.calls[0]?.[0] ?? '');
    expect(url).toContain('gemini-3.5-flash-lite:generateContent');
  });

  it('sin GEMINI_API_KEY no llama a la red y devuelve null (se usa el respaldo determinístico)', async () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    await expect(
      generateValorantChronicleImagePrompt(config, {
        agent: 'Clove',
        officialDescription: null,
        won: false,
      }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('devuelve null cuando la respuesta queda fuera de rango', async () => {
    fetchMock.mockResolvedValueOnce(
      respuestaJson({ candidates: [{ content: { parts: [{ text: 'muy corto' }] } }] }),
    );
    const config = loadConfig(geminiEnv());
    await expect(
      generateValorantChronicleImagePrompt(config, {
        agent: 'Clove',
        officialDescription: null,
        won: true,
      }),
    ).resolves.toBeNull();
  });

  it('con 403 (cuota) devuelve null sin lanzar', async () => {
    fetchMock.mockResolvedValue(new Response('quota', { status: 403 }));
    const config = loadConfig(geminiEnv());
    await expect(
      generateValorantChronicleImagePrompt(config, {
        agent: 'Clove',
        officialDescription: null,
        won: true,
      }),
    ).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });
});

// ── Guardrail de publicación: arte OFICIAL de valorant-api.com (sin IA) ─────
//
// El pipeline de crónicas de VALORANT ya NO genera imágenes con IA: usa el
// arte oficial (`assets.agent.full` de HenrikDev o el `displayIcon` del
// catálogo de agentes) y lo sube a Cloudinary. Sin arte disponible o con una
// subida fallida devuelve `null` y el llamador NO abre el hilo del foro.

describe('renderValorantChronicleImage: guardrail de arte oficial (sin IA)', () => {
  const fetchMock = vi.fn();

  /** Valores originales de las credenciales de Cloudinary (por si `.env` las define). */
  const envCloudinaryOriginal = {
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
  };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    // Sin credenciales Cloudinary la subida falla de forma determinista (sin red).
    delete process.env.CLOUDINARY_CLOUD_NAME;
    delete process.env.CLOUDINARY_API_KEY;
    delete process.env.CLOUDINARY_API_SECRET;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const [clave, valor] of Object.entries(envCloudinaryOriginal)) {
      if (valor === undefined) delete process.env[clave];
      else process.env[clave] = valor;
    }
  });

  it('sin arte disponible (ni agentArtUrl ni displayIcon) devuelve null y loguea', async () => {
    // El catálogo oficial de agentes (valorant-api.com) responde 404: no hay retrato.
    fetchMock.mockResolvedValue(new Response('no encontrado', { status: 404 }));

    const url = await renderValorantChronicleImage({
      riotId: 'Foo#BAR',
      agent: 'Clove',
      map: 'Ascent',
      won: true,
    });
    expect(url).toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('con agentArtUrl válido descarga el arte, lo valida e intenta la subida a Cloudinary', async () => {
    fetchMock.mockResolvedValueOnce(respuestaPng());

    const url = await renderValorantChronicleImage({
      riotId: 'Foo#BAR',
      agent: 'Clove',
      map: 'Ascent',
      won: true,
      agentArtUrl: 'https://valorant-api.com/artwork/clove.png',
    });

    // Arte descargado y validado (PNG): el pipeline llega a la subida, que
    // falla deterministamente sin credenciales CLOUDINARY_* (guardrail: null).
    expect(url).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalled();
  });

  it('rechaza un arte que no es imagen válida (bytes mágicos PNG/JPEG)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(Buffer.from('<html>basura</html>'.padEnd(2048, '.'))),
    );

    const url = await renderValorantChronicleImage({
      riotId: 'Foo#BAR',
      agent: 'Jett',
      map: 'Lotus',
      won: false,
      agentArtUrl: 'https://valorant-api.com/artwork/jett.png',
    });
    expect(url).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });
});
