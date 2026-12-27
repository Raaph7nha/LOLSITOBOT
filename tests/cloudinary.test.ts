import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBannerPublicId,
  computeBannerHash,
  deleteCloudinaryAsset,
  isCloudinaryConfigured,
  resolveEventBannerUrl,
  uploadEventBanner,
} from '../src/services/cloudinaryService.js';
import { logger } from '../src/utils/logger.js';

const TEST_CLOUD_NAME = 'ligoleyen-test';
const TEST_API_KEY = 'test-api-key';
const TEST_API_SECRET = 'test-api-secret';

const fetchMock = vi.fn();
const buffer = Buffer.from('imagen-falsa-de-prueba', 'utf8');

function stubCloudinaryEnv(): void {
  vi.stubEnv('CLOUDINARY_CLOUD_NAME', TEST_CLOUD_NAME);
  vi.stubEnv('CLOUDINARY_API_KEY', TEST_API_KEY);
  vi.stubEnv('CLOUDINARY_API_SECRET', TEST_API_SECRET);
}

function respuestaJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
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
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('computeBannerHash / buildBannerPublicId', () => {
  it('el hash es determinista, hex de 64 y depende del contenido', () => {
    const hash = computeBannerHash(buffer);
    expect(hash).toBe(computeBannerHash(Buffer.from('imagen-falsa-de-prueba', 'utf8')));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(computeBannerHash(Buffer.from('otro-contenido', 'utf8'))).not.toBe(hash);
  });

  it('el public_id combina el slug del hint con el prefijo del hash', () => {
    const publicId = buildBannerPublicId('Noche de ARAM — Sábado!', 'abcdef1234567890');
    expect(publicId).toBe('noche-de-aram-sabado-abcdef12');
  });

  it('un hint vacío o sin caracteres válidos cae en "banner"', () => {
    expect(buildBannerPublicId('', 'aaaabbbbccccdddd')).toBe('banner-aaaabbbb');
    expect(buildBannerPublicId(',,,', 'aaaabbbbccccdddd')).toBe('banner-aaaabbbb');
  });
});

describe('isCloudinaryConfigured', () => {
  it('false sin variables de entorno', () => {
    expect(isCloudinaryConfigured()).toBe(false);
  });

  it('false si falta alguna de las tres credenciales', () => {
    vi.stubEnv('CLOUDINARY_CLOUD_NAME', TEST_CLOUD_NAME);
    vi.stubEnv('CLOUDINARY_API_KEY', TEST_API_KEY);
    expect(isCloudinaryConfigured()).toBe(false);
  });

  it('true con las tres credenciales presente', () => {
    stubCloudinaryEnv();
    expect(isCloudinaryConfigured()).toBe(true);
  });
});

describe('uploadEventBanner', () => {
  it('sin credenciales no llama a la red y devuelve ok:false', async () => {
    const resultado = await uploadEventBanner(buffer, 'evento');
    expect(resultado.ok).toBe(false);
    if (!resultado.ok) expect(resultado.message).toContain('CLOUDINARY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sube a la carpeta ligoleyen/events con firma SHA-1 válida', async () => {
    stubCloudinaryEnv();
    fetchMock.mockResolvedValueOnce(
      respuestaJson({
        secure_url: 'https://res.cloudinary.com/ligoleyen-test/image/upload/v123/ligoleyen/events/banner.png',
        public_id: 'ligoleyen/events/banner',
      }),
    );

    const resultado = await uploadEventBanner(buffer, 'evento de prueba');
    expect(resultado).toEqual({
      ok: true,
      result: {
        secureUrl:
          'https://res.cloudinary.com/ligoleyen-test/image/upload/v123/ligoleyen/events/banner.png',
        publicId: 'ligoleyen/events/banner',
      },
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://api.cloudinary.com/v1_1/${TEST_CLOUD_NAME}/image/upload`,
    );
    expect(init.method).toBe('POST');

    const body = init.body as FormData;
    expect(String(body.get('folder'))).toBe('ligoleyen/events');
    expect(String(body.get('api_key'))).toBe(TEST_API_KEY);
    expect(String(body.get('public_id'))).toBe(
      buildBannerPublicId('evento de prueba', computeBannerHash(buffer)),
    );
    expect(body.get('file')).toBeInstanceOf(Blob);

    // La firma debe ser SHA-1 de los parámetros ordenados + apiSecret.
    const esperado = createHash('sha1')
      .update(
        ['folder', 'public_id', 'timestamp']
          .sort()
          .map((key) => `${key}=${String(body.get(key))}`)
          .join('&') + TEST_API_SECRET,
      )
      .digest('hex');
    expect(String(body.get('signature'))).toBe(esperado);
  });

  it('con HTTP 401 devuelve ok:false y loguea WARN', async () => {
    stubCloudinaryEnv();
    fetchMock.mockResolvedValueOnce(new Response('invalid credentials', { status: 401 }));
    const resultado = await uploadEventBanner(buffer, 'evento');
    expect(resultado.ok).toBe(false);
    if (!resultado.ok) expect(resultado.message).toContain('HTTP 401');
    expect(logger.warn).toHaveBeenCalled();
  });

  it('si fetch lanza (red/timeout) devuelve ok:false sin propagar', async () => {
    stubCloudinaryEnv();
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    const resultado = await uploadEventBanner(buffer, 'evento');
    expect(resultado.ok).toBe(false);
    if (!resultado.ok) expect(resultado.message).toContain('network down');
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('deleteCloudinaryAsset', () => {
  it('sin credenciales no llama a la red', async () => {
    await expect(deleteCloudinaryAsset('ligoleyen/events/x')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sin public_id no llama a la red', async () => {
    stubCloudinaryEnv();
    await expect(deleteCloudinaryAsset('')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('llama a image/destroy con firma SHA-1', async () => {
    stubCloudinaryEnv();
    fetchMock.mockResolvedValueOnce(respuestaJson({ result: 'destroyed' }));
    await deleteCloudinaryAsset('ligoleyen/events/mi-banner');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://api.cloudinary.com/v1_1/${TEST_CLOUD_NAME}/image/destroy`,
    );
    const body = init.body as FormData;
    expect(String(body.get('public_id'))).toBe('ligoleyen/events/mi-banner');
    const esperado = createHash('sha1')
      .update(
        ['public_id', 'timestamp']
          .sort()
          .map((key) => `${key}=${String(body.get(key))}`)
          .join('&') + TEST_API_SECRET,
      )
      .digest('hex');
    expect(String(body.get('signature'))).toBe(esperado);
  });

  it('captura los errores silenciosamente (nunca lanza)', async () => {
    stubCloudinaryEnv();
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(deleteCloudinaryAsset('ligoleyen/events/x')).resolves.toBeUndefined();
  });

  it('tolera respuestas no-2xx sin lanzar', async () => {
    stubCloudinaryEnv();
    fetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    await expect(deleteCloudinaryAsset('ligoleyen/events/x')).resolves.toBeUndefined();
  });
});

describe('resolveEventBannerUrl (caché event_banners)', () => {
  it('con acierto de caché no sube nada y devuelve la URL existente', async () => {
    stubCloudinaryEnv();
    const bannerHash = computeBannerHash(buffer);
    const almacen = crearAlmacenFalso({
      [bannerHash]: {
        secureUrl: 'https://res.cloudinary.com/x/y.png',
        publicId: 'ligoleyen/events/y',
      },
    });

    const resuelto = await resolveEventBannerUrl(buffer, 'evento', almacen);
    expect(resuelto).toEqual({
      status: 'resolved',
      secureUrl: 'https://res.cloudinary.com/x/y.png',
      publicId: 'ligoleyen/events/y',
      fromCache: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(almacen.guardados).toHaveLength(0);
  });

  it('sin caché sube y guarda solo la URL (nunca el binario)', async () => {
    stubCloudinaryEnv();
    fetchMock.mockResolvedValueOnce(
      respuestaJson({
        secure_url: 'https://res.cloudinary.com/x/nuevo.png',
        public_id: 'ligoleyen/events/nuevo',
      }),
    );
    const almacen = crearAlmacenFalso();

    const resuelto = await resolveEventBannerUrl(buffer, 'evento', almacen);
    expect(resuelto).toEqual({
      status: 'resolved',
      secureUrl: 'https://res.cloudinary.com/x/nuevo.png',
      publicId: 'ligoleyen/events/nuevo',
      fromCache: false,
    });
    expect(almacen.guardados).toEqual([
      {
        bannerHash: computeBannerHash(buffer),
        secureUrl: 'https://res.cloudinary.com/x/nuevo.png',
        publicId: 'ligoleyen/events/nuevo',
      },
    ]);
    // La entrada guardada no contiene base64 ni el buffer.
    const serializado = JSON.stringify(almacen.guardados[0]);
    expect(serializado).not.toContain(buffer.toString('utf8'));
  });

  it('sin credenciales de Cloudinary devuelve not-configured (fallback del llamador)', async () => {
    const almacen = crearAlmacenFalso();
    await expect(resolveEventBannerUrl(buffer, 'evento', almacen)).resolves.toEqual({
      status: 'not-configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(almacen.guardados).toHaveLength(0);
  });

  it('si la subida falla devuelve failed con mensaje sin guardar nada', async () => {
    stubCloudinaryEnv();
    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }));
    const almacen = crearAlmacenFalso();
    const resolucion = await resolveEventBannerUrl(buffer, 'evento', almacen);
    expect(resolucion.status).toBe('failed');
    if (resolucion.status === 'failed') expect(resolucion.message).toContain('HTTP 500');
    expect(almacen.guardados).toHaveLength(0);
  });

  it('funciona sin almacén de caché (solo sube)', async () => {
    stubCloudinaryEnv();
    fetchMock.mockResolvedValueOnce(
      respuestaJson({ secure_url: 'https://res.cloudinary.com/x/z.png', public_id: 'p/z' }),
    );
    await expect(resolveEventBannerUrl(buffer, 'evento', null)).resolves.toEqual({
      status: 'resolved',
      secureUrl: 'https://res.cloudinary.com/x/z.png',
      publicId: 'p/z',
      fromCache: false,
    });
  });

  it('un fallo de la caché no rompe el flujo (sube igualmente)', async () => {
    stubCloudinaryEnv();
    const almacenRoto = {
      async getEventBannerByHash() {
        throw new Error('db down');
      },
      async saveEventBanner() {
        throw new Error('db down');
      },
    };
    fetchMock.mockResolvedValueOnce(
      respuestaJson({ secure_url: 'https://res.cloudinary.com/x/w.png', public_id: 'p/w' }),
    );
    await expect(resolveEventBannerUrl(buffer, 'evento', almacenRoto)).resolves.toEqual({
      status: 'resolved',
      secureUrl: 'https://res.cloudinary.com/x/w.png',
      publicId: 'p/w',
      fromCache: false,
    });
  });
});
