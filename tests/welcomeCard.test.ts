import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONFIG_BIENVENIDA_DEFECTO,
  WELCOME_CARD_ALTO,
  WELCOME_CARD_ANCHO,
  WELCOME_TOP_TEXT_DEFAULT,
  WELCOME_TOP_TEXT_MAX,
  componerTarjetaBienvenida,
  descargarImagenBienvenida,
  esUrlImagenBienvenidaValida,
  invalidarConfiguracionBienvenida,
  limpiarCacheImagenesBienvenida,
  obtenerConfiguracionBienvenida,
  sanearTextoBienvenida,
  type WelcomeConfigStore,
} from '../src/services/welcomeCardService.js';
import {
  bodyTieneCamposBienvenida,
  normalizarConfigBienvenida,
  parsearImagenBienvenida,
  serializarConfigBienvenida,
} from '../src/web/welcomeRoutes.js';
import type { DiscordWelcomeConfig } from '../src/types/app.js';

/**
 * Pruebas del configurador de tarjeta de bienvenida del panel `/admin`:
 * validación de URLs/texto (`welcomeCardService` + `welcomeRoutes`), caché de
 * configuración y fallback seguro del compositor (fondo/avatar/marco que
 * faltan o fallan al descargarse siempre producen un PNG 1024×512 válido).
 */

/** PNG 1×1 válido en base64 (fuente para las pruebas de composición). */
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_1X1 = Buffer.from(PNG_1X1_BASE64, 'base64');
const DATA_URL_PNG_1X1 = `data:image/png;base64,${PNG_1X1_BASE64}`;

/** Dimensiones de un PNG leídas del chunk IHDR (firma + ancho/alto big-endian). */
function dimensionesPng(buffer: Buffer): { ancho: number; alto: number } | null {
  const firmaPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(firmaPng)) return null;
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  return { ancho: buffer.readUInt32BE(16), alto: buffer.readUInt32BE(20) };
}

/** Store de configuración de bienvenida de prueba. */
function storeFake(valor: DiscordWelcomeConfig | null | Error): WelcomeConfigStore & {
  llamadas: number;
} {
  return {
    llamadas: 0,
    async obtenerConfigBienvenida() {
      this.llamadas += 1;
      if (valor instanceof Error) throw valor;
      return valor;
    },
  };
}

/** Config de bienvenida de prueba con valores arbitrarios. */
function configPrueba(sobrescrituras: Partial<DiscordWelcomeConfig> = {}): DiscordWelcomeConfig {
  return {
    enabled: true,
    backgroundUrl: 'https://cdn.ejemplo.com/fondo.png',
    frameUrl: 'https://cdn.ejemplo.com/marco.png',
    topText: 'BIENVENIDO A PRUEBA',
    updatedBy: '1557880079407906909',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...sobrescrituras,
  };
}

beforeEach(() => {
  invalidarConfiguracionBienvenida();
  limpiarCacheImagenesBienvenida();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Validación de URLs ───────────────────────────────────────────────────────

describe('esUrlImagenBienvenidaValida', () => {
  it('acepta solo URLs https de hasta 512 caracteres', () => {
    expect(esUrlImagenBienvenidaValida('https://cdn.ejemplo.com/a.png')).toBe(true);
    expect(esUrlImagenBienvenidaValida('https://res.cloudinary.com/demo/image.png')).toBe(true);
    // 14 (prefijo) + 490 = 504 caracteres: dentro del límite.
    expect(esUrlImagenBienvenidaValida(`https://e.com/${'a'.repeat(490)}`)).toBe(true);
  });

  it('rechaza http, ftp, vacías, largas o no-string', () => {
    expect(esUrlImagenBienvenidaValida('http://cdn.ejemplo.com/a.png')).toBe(false);
    expect(esUrlImagenBienvenidaValida('ftp://ejemplo.com/a.png')).toBe(false);
    expect(esUrlImagenBienvenidaValida('data:image/png;base64,AAAA')).toBe(false);
    expect(esUrlImagenBienvenidaValida('   ')).toBe(false);
    expect(esUrlImagenBienvenidaValida('')).toBe(false);
    expect(esUrlImagenBienvenidaValida(`https://e.com/${'a'.repeat(520)}`)).toBe(false);
    expect(esUrlImagenBienvenidaValida(null)).toBe(false);
    expect(esUrlImagenBienvenidaValida(42)).toBe(false);
  });
});

// ── Validación del texto superior ────────────────────────────────────────────

describe('sanearTextoBienvenida', () => {
  it('colapsa espacios, pasa a mayúsculas y recorta', () => {
    expect(sanearTextoBienvenida('  bienvenido   a   ligoleyen ')).toBe('BIENVENIDO A LIGOLEYEN');
    expect(sanearTextoBienvenida('hola mundo 123!')).toBe('HOLA MUNDO 123!');
  });

  it('descarta caracteres fuera del Latin-1 que cubre la fuente', () => {
    expect(sanearTextoBienvenida('BIENV…')).toBe('BIENV');
    expect(sanearTextoBienvenida('a\u0000b\u001Fc')).toBe('ABC');
  });

  it('limita a 60 caracteres y devuelve vacío con no-strings', () => {
    const largo = 'A'.repeat(WELCOME_TOP_TEXT_MAX + 30);
    expect(sanearTextoBienvenida(largo)).toHaveLength(WELCOME_TOP_TEXT_MAX);
    expect(sanearTextoBienvenida(null)).toBe('');
    expect(sanearTextoBienvenida(42)).toBe('');
    expect(sanearTextoBienvenida('   ')).toBe('');
  });
});

// ── Parseo de imágenes subidas ───────────────────────────────────────────────

describe('parsearImagenBienvenida', () => {
  it('convierte data URLs png/jpeg/webp/gif válidos', () => {
    const png = parsearImagenBienvenida(DATA_URL_PNG_1X1);
    expect(png?.mime).toBe('image/png');
    expect(png?.extension).toBe('png');
    expect(png?.buffer.length).toBeGreaterThan(0);

    expect(parsearImagenBienvenida('data:image/jpeg;base64,AAAA')?.extension).toBe('jpg');
    expect(parsearImagenBienvenida('data:image/jpeg;base64,AAAA')?.mime).toBe('image/jpeg');
    expect(parsearImagenBienvenida('data:image/apng;base64,AAAA')?.extension).toBe('png');
    expect(parsearImagenBienvenida('data:image/webp;base64,AAAA')?.mime).toBe('image/webp');
    expect(parsearImagenBienvenida('data:image/gif;base64,AAAA')?.mime).toBe('image/gif');
  });

  it('rechaza esquemas no permitidos, datos vacíos o > 8 MB', () => {
    expect(parsearImagenBienvenida('https://ejemplo.com/imagen.png')).toBeNull();
    expect(parsearImagenBienvenida('data:image/svg+xml;base64,AAAA')).toBeNull();
    expect(parsearImagenBienvenida('data:image/png;base64,')).toBeNull();
    expect(parsearImagenBienvenida(123)).toBeNull();
    expect(parsearImagenBienvenida(null)).toBeNull();

    const enorme = Buffer.alloc(8 * 1024 * 1024 + 1, 1);
    expect(parsearImagenBienvenida(`data:image/png;base64,${enorme.toString('base64')}`)).toBeNull();
  });
});

// ── Normalización del body del configurador ─────────────────────────────────

describe('normalizarConfigBienvenida', () => {
  it('un body vacío aplica los defaults (desactivada + texto por defecto)', () => {
    const normalizada = normalizarConfigBienvenida({});
    expect(normalizada.enabled).toBe(false);
    expect(normalizada.topText).toBe(WELCOME_TOP_TEXT_DEFAULT);
    expect(normalizada.backgroundUrl).toBeNull();
    expect(normalizada.frameUrl).toBeNull();
    expect(normalizada.fondoSubida).toBeNull();
    expect(normalizada.marcoSubida).toBeNull();
  });

  it('normaliza enabled, topText y URLs https', () => {
    const normalizada = normalizarConfigBienvenida({
      enabled: true,
      topText: '  bienvenido a ligsitobot  ',
      backgroundUrl: ' https://cdn.ejemplo.com/fondo.png ',
      frameUrl: '',
    });
    expect(normalizada.enabled).toBe(true);
    expect(normalizada.topText).toBe('BIENVENIDO A LIGSITOBOT');
    expect(normalizada.backgroundUrl).toBe('https://cdn.ejemplo.com/fondo.png');
    expect(normalizada.frameUrl).toBeNull();
  });

  it('rechaza menciones peligrosas y textos demasiado largos', () => {
    expect(() => normalizarConfigBienvenida({ topText: 'hola @everyone' })).toThrow(/@everyone/i);
    expect(() => normalizarConfigBienvenida({ topText: 'AVISO @HERE' })).toThrow(/@here/i);
    expect(() => normalizarConfigBienvenida({ topText: 'A'.repeat(WELCOME_TOP_TEXT_MAX + 1) })).toThrow(
      /l[íi]mite/i,
    );
    expect(() => normalizarConfigBienvenida({ topText: 42 })).toThrow(/texto/i);
  });

  it('rechaza URLs no-https y acepta subidas de imagen válidas', () => {
    expect(() => normalizarConfigBienvenida({ backgroundUrl: 'http://inseguro.com/a.png' })).toThrow();
    expect(() => normalizarConfigBienvenida({ frameUrl: 'ftp://ejemplo.com/marco.png' })).toThrow();
    expect(() => normalizarConfigBienvenida({ backgroundUrl: 42 })).toThrow();

    const conSubida = normalizarConfigBienvenida({ backgroundDataUrl: DATA_URL_PNG_1X1 });
    expect(conSubida.fondoSubida?.mime).toBe('image/png');
    expect(() => normalizarConfigBienvenida({ backgroundDataUrl: 'no-es-un-data-url' })).toThrow();
    expect(() => normalizarConfigBienvenida({ frameDataUrl: 'data:image/svg+xml;base64,AAAA' })).toThrow();
  });

  it('un topText vacío conserva el default', () => {
    expect(normalizarConfigBienvenida({ topText: '   ' }).topText).toBe(WELCOME_TOP_TEXT_DEFAULT);
  });
});

describe('bodyTieneCamposBienvenida y serializarConfigBienvenida', () => {
  it('detecta si el body trae campos del configurador', () => {
    expect(bodyTieneCamposBienvenida({})).toBe(false);
    expect(bodyTieneCamposBienvenida({ enabled: true })).toBe(true);
    expect(bodyTieneCamposBienvenida({ topText: '' })).toBe(true);
    expect(bodyTieneCamposBienvenida({ backgroundDataUrl: DATA_URL_PNG_1X1 })).toBe(true);
  });

  it('serializa la configuración con updatedAt null si nunca se guardó', () => {
    const serializada = serializarConfigBienvenida(CONFIG_BIENVENIDA_DEFECTO);
    expect(serializada.updatedAt).toBeNull();
    expect(serializada.updatedBy).toBeNull();
    expect(serializada.topText).toBe(WELCOME_TOP_TEXT_DEFAULT);

    const guardada = serializarConfigBienvenida(configPrueba());
    expect(guardada.updatedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(guardada.enabled).toBe(true);
  });
});

// ── Caché de configuración ───────────────────────────────────────────────────

describe('obtenerConfiguracionBienvenida', () => {
  it('sin fila guardada devuelve la configuración por defecto (desactivada)', async () => {
    const store = storeFake(null);
    const config = await obtenerConfiguracionBienvenida(store);
    expect(config.enabled).toBe(false);
    expect(config.topText).toBe(WELCOME_TOP_TEXT_DEFAULT);
  });

  it('usa la caché en memoria: la segunda lectura no vuelve a consultar el store', async () => {
    const store = storeFake(configPrueba());
    const primera = await obtenerConfiguracionBienvenida(store);
    const segunda = await obtenerConfiguracionBienvenida(store);
    expect(store.llamadas).toBe(1);
    expect(primera).toEqual(segunda);
    expect(primera.topText).toBe('BIENVENIDO A PRUEBA');
  });

  it('invalidarConfiguracionBienvenida fuerza una nueva lectura', async () => {
    const store = storeFake(configPrueba({ enabled: false }));
    await obtenerConfiguracionBienvenida(store);
    invalidarConfiguracionBienvenida();
    const config = await obtenerConfiguracionBienvenida(store);
    expect(store.llamadas).toBe(2);
    expect(config.enabled).toBe(false);
  });

  it('un fallo del store degrada a la configuración por defecto sin lanzar', async () => {
    const store = storeFake(new Error('neon-caído'));
    await expect(obtenerConfiguracionBienvenida(store)).resolves.toMatchObject({
      enabled: false,
      topText: WELCOME_TOP_TEXT_DEFAULT,
    });
  });
});

// ── Descarga de imágenes ─────────────────────────────────────────────────────

describe('descargarImagenBienvenida', () => {
  it('descarga una imagen https válida y la cachea en memoria', async () => {
    const fetchMock = vi.fn(async () => new Response(PNG_1X1, {
      headers: { 'content-type': 'image/png' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const primera = await descargarImagenBienvenida('https://cdn.ejemplo.com/fondo.png');
    const segunda = await descargarImagenBienvenida('https://cdn.ejemplo.com/fondo.png');
    expect(primera?.equals(PNG_1X1)).toBe(true);
    expect(segunda?.equals(PNG_1X1)).toBe(true);
    // La caché en memoria evita la segunda descarga de la misma URL.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rechaza URLs no-https sin llegar a descargar', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await descargarImagenBienvenida('http://inseguro.com/a.png')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('devuelve null ante HTTP no-2xx, Content-Type no-imagen o bodies vacíos', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('404')) {
          return new Response('no existe', { status: 404 });
        }
        if (url.includes('html')) {
          return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
        }
        return new Response('', { headers: { 'content-type': 'image/png' } });
      }),
    );
    expect(await descargarImagenBienvenida('https://cdn.ejemplo.com/404.png')).toBeNull();
    expect(await descargarImagenBienvenida('https://cdn.ejemplo.com/pagina.html')).toBeNull();
    expect(await descargarImagenBienvenida('https://cdn.ejemplo.com/vacio.png')).toBeNull();
  });
});

// ── Composición de la tarjeta (fallback seguro) ─────────────────────────────

describe('componerTarjetaBienvenida', () => {
  it('sin ninguna imagen produce un PNG 1024×512 válido (fondo de respaldo)', async () => {
    const tarjeta = await componerTarjetaBienvenida({
      backgroundUrl: null,
      frameUrl: null,
      topText: WELCOME_TOP_TEXT_DEFAULT,
      avatarUrl: null,
    });
    const dimensiones = dimensionesPng(tarjeta.buffer);
    expect(dimensiones).not.toBeNull();
    expect(dimensiones?.ancho).toBe(WELCOME_CARD_ANCHO);
    expect(dimensiones?.alto).toBe(WELCOME_CARD_ALTO);
    expect(tarjeta.capas).toEqual({ fondo: false, avatar: false, marco: false, texto: true });
    expect(tarjeta.usoFallback).toBe(true);
  });

  it('un texto superior vacío omite la capa de texto sin fallar', async () => {
    const tarjeta = await componerTarjetaBienvenida({
      backgroundUrl: null,
      frameUrl: null,
      topText: '',
      avatarUrl: null,
    });
    expect(dimensionesPng(tarjeta.buffer)).not.toBeNull();
    expect(tarjeta.capas.texto).toBe(false);
  });

  it('compone fondo + avatar + marco cuando las URLs responden (con caché)', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('invalida')) return new Response('no', { status: 500 });
      return new Response(PNG_1X1, { headers: { 'content-type': 'image/png' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const tarjeta = await componerTarjetaBienvenida({
      backgroundUrl: 'https://cdn.ejemplo.com/fondo.png',
      frameUrl: 'https://cdn.ejemplo.com/marco.png',
      topText: 'BIENVENIDO A LIGOLEYEN',
      avatarUrl: 'https://cdn.discordapp.com/avatars/123/abc.png',
    });
    expect(dimensionesPng(tarjeta.buffer)).not.toBeNull();
    expect(tarjeta.capas).toEqual({ fondo: true, avatar: true, marco: true, texto: true });
    expect(tarjeta.usoFallback).toBe(false);
    // Cada URL se descarga una sola vez (caché en memoria de imágenes).
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('un fallo en la descarga del avatar NO rompe la tarjeta (tolerancia explícita)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('avatars')) return new Response('nope', { status: 404 });
        return new Response(PNG_1X1, { headers: { 'content-type': 'image/png' } });
      }),
    );

    const tarjeta = await componerTarjetaBienvenida({
      backgroundUrl: 'https://cdn.ejemplo.com/fondo.png',
      frameUrl: null,
      topText: 'BIENVENIDO',
      avatarUrl: 'https://cdn.discordapp.com/avatars/123/caido.png',
    });
    expect(dimensionesPng(tarjeta.buffer)).not.toBeNull();
    expect(tarjeta.capas.avatar).toBe(false);
    expect(tarjeta.capas.fondo).toBe(true);
    expect(tarjeta.usoFallback).toBe(true);
  });

  it('un fondo que falla al decodificar degrada al degradado de respaldo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('esto-no-es-una-imagen', {
        headers: { 'content-type': 'image/png' },
      })),
    );

    const tarjeta = await componerTarjetaBienvenida({
      backgroundUrl: 'https://cdn.ejemplo.com/rota.png',
      frameUrl: null,
      topText: 'BIENVENIDO',
      avatarUrl: null,
    });
    expect(dimensionesPng(tarjeta.buffer)).not.toBeNull();
    expect(tarjeta.capas.fondo).toBe(false);
    expect(tarjeta.usoFallback).toBe(true);
  });
});