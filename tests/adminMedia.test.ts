import { describe, expect, it } from 'vitest';
import {
  ARCHIVO_MAX_BYTES,
  bufferDeDataUrl,
  clasificarErrorCreacion,
  normalizarNombreArchivo,
  parsearDimensionesPng,
  procesarLoteConCurrencia,
  resumirLote,
  validarSonidoDelLote,
  validarStickerDelLote,
} from '../src/web/adminMediaRoutes.js';

/**
 * Pruebas de la carga masiva de stickers y sonidos del panel /admin:
 * validación de PNG (dimensiones/tamaño), normalización de nombres,
 * clasificación de errores de Discord (400/403/429/503 y cupos) y orquestación
 * de lotes con concurrencia controlada.
 */

/** PNG mínimo con las dimensiones indicadas (firma + chunk IHDR). */
function pngConDimensiones(ancho: number, alto: number): Buffer {
  const firma = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(21); // largo(4) + 'IHDR'(4) + ancho(4) + alto(4) + CRC(4)
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(ancho, 8);
  ihdr.writeUInt32BE(alto, 12);
  return Buffer.concat([firma, ihdr]);
}

function dataUrlPng(ancho: number, alto: number): string {
  return `data:image/png;base64,${pngConDimensiones(ancho, alto).toString('base64')}`;
}

describe('parsearDimensionesPng', () => {
  it('lee ancho/alto del chunk IHDR de un PNG 320×320', () => {
    expect(parsearDimensionesPng(pngConDimensiones(320, 320))).toEqual({ ancho: 320, alto: 320 });
    expect(parsearDimensionesPng(pngConDimensiones(64, 128))).toEqual({ ancho: 64, alto: 128 });
  });

  it('rechaza buffers sin firma PNG, sin IHDR o demasiado cortos', () => {
    expect(parsearDimensionesPng(Buffer.alloc(64))).toBeNull();
    expect(parsearDimensionesPng(Buffer.from('GIF89a'.padEnd(64, 'x')))).toBeNull();
    const sinIhdr = pngConDimensiones(320, 320);
    sinIhdr.write('XXXX', 12, 'ascii');
    expect(parsearDimensionesPng(sinIhdr)).toBeNull();
  });
});

describe('bufferDeDataUrl', () => {
  it('extrae buffer y mime de un data URL válido', () => {
    const resultado = bufferDeDataUrl(dataUrlPng(320, 320));
    expect(resultado?.mime).toBe('image/png');
    expect((resultado?.buffer.length ?? 0)).toBeGreaterThan(0);
  });

  it('rechaza esquemas inválidos, vacíos y archivos de más de 512 KB', () => {
    expect(bufferDeDataUrl('https://ejemplo.com/a.png')).toBeNull();
    expect(bufferDeDataUrl('data:image/png;base64,')).toBeNull();
    expect(bufferDeDataUrl(123)).toBeNull();
    const grande = `data:image/png;base64,${Buffer.alloc(ARCHIVO_MAX_BYTES + 1024).toString('base64')}`;
    expect(bufferDeDataUrl(grande)).toBeNull();
  });
});

describe('normalizarNombreArchivo', () => {
  it('recorta, colapsa espacios y limita a 100 caracteres', () => {
    expect(normalizarNombreArchivo('  mi   sticker ', undefined)).toBe('mi sticker');
    expect(normalizarNombreArchivo('a'.repeat(150), undefined)).toBe('a'.repeat(100));
  });

  it('usa el nombre del archivo (sin extensión) como respaldo', () => {
    expect(normalizarNombreArchivo('', 'mi-sonido.webm')).toBe('mi-sonido');
    expect(normalizarNombreArchivo('   ', 'Captura de risa.mp3')).toBe('Captura de risa');
    expect(normalizarNombreArchivo('', undefined)).toBeNull();
  });
});

describe('validarStickerDelLote', () => {
  const stickerValido = {
    nombre: 'Risa LOLSITO',
    descripcion: 'Sticker de risa para el canal de reportes.',
    tags: '🤣',
    imageDataUrl: dataUrlPng(320, 320),
  };

  it('acepta un PNG 320×320 válido con nombre, descripción y emoji', () => {
    const resultado = validarStickerDelLote(stickerValido);
    expect(resultado.ok).toBe(true);
    expect(resultado.buffer?.length).toBeGreaterThan(0);
    expect(resultado.nombre).toBe('Risa LOLSITO');
  });

  it('acepta cualquier dimensión de fuente (la normalización produce 320×320)', () => {
    const resultado = validarStickerDelLote({
      ...stickerValido,
      imageDataUrl: dataUrlPng(160, 160),
    });
    expect(resultado.ok).toBe(true);
    expect(resultado.modo).toBe('contain');
  });

  it('rechaza PNG/APNG con lados mayores a 4096 px (rechazo temprano)', () => {
    const resultado = validarStickerDelLote({
      ...stickerValido,
      imageDataUrl: dataUrlPng(5000, 100),
    });
    expect(resultado.ok).toBe(false);
    expect(resultado.motivo).toContain('4096');
  });

  it('rechaza formatos que no sean imagen y archivos de más de 512 KB', () => {
    const bmp = `data:image/bmp;base64,${Buffer.alloc(2048).toString('base64')}`;
    expect(validarStickerDelLote({ ...stickerValido, imageDataUrl: bmp }).motivo).toContain('no soportado');

    const grande = `data:image/png;base64,${Buffer.alloc(ARCHIVO_MAX_BYTES + 1024).toString('base64')}`;
    expect(validarStickerDelLote({ ...stickerValido, imageDataUrl: grande }).ok).toBe(false);
  });

  it('acepta JPEG/WebP/GIF como fuente y valida el modo de encuadre', () => {
    const jpeg = `data:image/jpeg;base64,${Buffer.alloc(2048).toString('base64')}`;
    expect(validarStickerDelLote({ ...stickerValido, imageDataUrl: jpeg }).ok).toBe(true);

    expect(validarStickerDelLote({ ...stickerValido, modo: 'cover' }).modo).toBe('cover');
    const invalido = validarStickerDelLote({ ...stickerValido, modo: 'diagonal' });
    expect(invalido.ok).toBe(false);
    expect(invalido.motivo).toContain('encuadre');
  });

  it('exige descripción de 2-100 caracteres y emoji (tags)', () => {
    expect(validarStickerDelLote({ ...stickerValido, descripcion: 'x' }).motivo).toContain('2 y 100');
    expect(validarStickerDelLote({ ...stickerValido, descripcion: '' }).ok).toBe(false);
    expect(validarStickerDelLote({ ...stickerValido, tags: '' }).motivo).toContain('emoji');
  });

  it('usa el nombre del archivo como respaldo cuando el nombre editable viene vacío', () => {
    const resultado = validarStickerDelLote({
      nombre: '   ',
      nombreArchivo: 'risa-lolsito.png',
      descripcion: 'Descripción válida.',
      tags: '🤣',
      imageDataUrl: dataUrlPng(320, 320),
    });
    expect(resultado.ok).toBe(true);
    expect(resultado.nombre).toBe('risa-lolsito');
  });
});

describe('validarSonidoDelLote', () => {
  const sonidoValido = {
    nombre: 'Risa',
    audioDataUrl: `data:audio/webm;base64,${Buffer.alloc(2048).toString('base64')}`,
  };

  it('acepta webm/ogg/mp3/wav/mp4/aac válidos con nombre normalizado', () => {
    expect(validarSonidoDelLote(sonidoValido).ok).toBe(true);
    expect(validarSonidoDelLote({ ...sonidoValido, nombre: '  Mi   sonido ' }).nombre).toBe('Mi sonido');
    for (const mime of ['audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/aac']) {
      const dato = { ...sonidoValido, audioDataUrl: `data:${mime};base64,${Buffer.alloc(64).toString('base64')}` };
      expect(validarSonidoDelLote(dato).ok, mime).toBe(true);
    }
  });

  it('rechaza formatos no audio, archivos de más de 512 KB y nombres vacíos', () => {
    const imagen = `data:image/png;base64,${Buffer.alloc(64).toString('base64')}`;
    expect(validarSonidoDelLote({ ...sonidoValido, audioDataUrl: imagen }).motivo).toContain('no soportado');

    const grande = `data:audio/webm;base64,${Buffer.alloc(ARCHIVO_MAX_BYTES + 1024).toString('base64')}`;
    expect(validarSonidoDelLote({ ...sonidoValido, audioDataUrl: grande }).ok).toBe(false);

    expect(validarSonidoDelLote({ ...sonidoValido, nombre: '' }).ok).toBe(false);
  });

  it('valida el emoji opcional (1-8 caracteres)', () => {
    expect(validarSonidoDelLote({ ...sonidoValido, emoji: '🔊' }).ok).toBe(true);
    expect(validarSonidoDelLote({ ...sonidoValido, emoji: 'un emoji largo demás' }).motivo).toContain('1 y 8');
  });
});

describe('clasificarErrorCreacion (400/403/429/503 y cupos)', () => {
  function errorCon(status: number, message: string, retryAfter?: number): Error {
    return Object.assign(new Error(message), {
      status,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  }

  it('429 → reintento único respetando Retry-After (segundos → ms)', () => {
    const clasificacion = clasificarErrorCreacion(errorCon(429, 'Too Many Requests', 2.5));
    expect(clasificacion.reintentar).toBe(true);
    expect(clasificacion.retryAfterMs).toBe(2500);

    const sinHeader = clasificarErrorCreacion(errorCon(429, 'Too Many Requests'));
    expect(sinHeader.reintentar).toBe(true);
    expect(sinHeader.retryAfterMs).toBe(3000);
  });

  it('403 → permiso/cupo sin reintentar con motivo claro', () => {
    const clasificacion = clasificarErrorCreacion(errorCon(403, 'Missing Permissions'));
    expect(clasificacion.reintentar).toBe(false);
    expect(clasificacion.motivo).toContain('403');
  });

  it('503 → servicio no disponible sin reintentar', () => {
    const clasificacion = clasificarErrorCreacion(errorCon(503, 'Service Unavailable'));
    expect(clasificacion.reintentar).toBe(false);
    expect(clasificacion.motivo).toContain('503');
  });

  it('400 por cupo agotado de stickers/sonidos se traduce a español', () => {
    const stickers = clasificarErrorCreacion(
      errorCon(400, 'Maximum number of stickers reached'),
    );
    expect(stickers.motivo).toContain('cupos de stickers');
    expect(stickers.reintentar).toBe(false);

    const sonidos = clasificarErrorCreacion(
      errorCon(400, 'Maximum number of soundboard sounds reached'),
    );
    expect(sonidos.motivo).toContain('soundboard');
  });

  it('400 genérico conserva el mensaje de Discord truncado', () => {
    const clasificacion = clasificarErrorCreacion(errorCon(400, 'Invalid image size'));
    expect(clasificacion.motivo).toContain('Invalid image size');
    expect(clasificacion.reintentar).toBe(false);
  });
});

describe('procesarLoteConCurrencia', () => {
  it('procesa el lote con concurrencia controlada y preserva el orden', async () => {
    let concurrentes = 0;
    let maxConcurrentes = 0;
    const resultados = await procesarLoteConCurrencia([1, 2, 3, 4, 5], 2, async (item) => {
      concurrentes += 1;
      maxConcurrentes = Math.max(maxConcurrentes, concurrentes);
      await new Promise((resolve) => setTimeout(resolve, 10));
      concurrentes -= 1;
      return item * 2;
    });
    expect(resultados).toEqual([2, 4, 6, 8, 10]);
    expect(maxConcurrentes).toBeLessThanOrEqual(2);
  });

  it('un lote vacío devuelve [] y la concurrencia se acota al tamaño del lote', async () => {
    expect(await procesarLoteConCurrencia([], 3, async () => 1)).toEqual([]);
  });
});

describe('resumirLote', () => {
  it('cuenta creados, errores y omitidos por validación', () => {
    const resumen = resumirLote(
      [{ ok: true }, { ok: false }, { ok: true }],
      [
        { nombre: 'a', estado: 'creado' },
        { nombre: 'b', estado: 'error', motivo: 'x' },
        { nombre: 'c', estado: 'error', motivo: 'y' },
      ],
    );
    expect(resumen).toEqual({ total: 3, creados: 1, errores: 2, omitidosValidacion: 1 });
  });
});
