import { describe, expect, it } from 'vitest';
import { Jimp } from 'jimp';
import {
  STICKER_MAX_LADO,
  STICKER_PX,
  esModoEncuadreSticker,
  normalizarStickerABuffer,
} from '../src/services/stickerService.js';

/**
 * Pruebas de la normalización de stickers a PNG 320×320 centrado
 * (`services/stickerService.ts`): recorte/centrado contain (lienzo
 * transparente) y cover (centrado), validación de fuentes inválidas y de
 * dimensiones excesivas. Las fuentes se construyen con `bitmap.data` crudo
 * (RGBA) para no depender de la semántica de colores del constructor de jimp.
 */

/** PNG opaco de `ancho`×`alto` relleno de rojo (bitmap RGBA crudo). */
async function pngRojo(ancho: number, alto: number): Promise<Buffer> {
  const imagen = new Jimp({ width: ancho, height: alto });
  for (let i = 0; i < imagen.bitmap.data.length; i += 4) {
    imagen.bitmap.data[i] = 255; // R
    imagen.bitmap.data[i + 1] = 0; // G
    imagen.bitmap.data[i + 2] = 0; // B
    imagen.bitmap.data[i + 3] = 255; // A
  }
  return imagen.getBuffer('image/png');
}

/** Tipo de instancia de jimp 2.x (derivado de `Jimp.read`). */
type ImagenJimp = Awaited<ReturnType<typeof Jimp.read>>;

/** RGBA del pixel (x, y) de un PNG ya decodificado. */
function rgba(imagen: ImagenJimp, x: number, y: number): [number, number, number, number] {
  const offset = y * imagen.width * 4 + x * 4;
  return [
    imagen.bitmap.data[offset],
    imagen.bitmap.data[offset + 1],
    imagen.bitmap.data[offset + 2],
    imagen.bitmap.data[offset + 3],
  ];
}

describe('esModoEncuadreSticker', () => {
  it('acepta contain y cover; rechaza cualquier otro valor', () => {
    expect(esModoEncuadreSticker('contain')).toBe(true);
    expect(esModoEncuadreSticker('cover')).toBe(true);
    expect(esModoEncuadreSticker('CONTAIN')).toBe(false);
    expect(esModoEncuadreSticker('crop')).toBe(false);
    expect(esModoEncuadreSticker(undefined)).toBe(false);
    expect(esModoEncuadreSticker(320)).toBe(false);
  });
});

describe('normalizarStickerABuffer: contain (lienzo transparente)', () => {
  it('escala 640×320 a 320×320 PNG centrado con letterbox transparente', async () => {
    const fuente = await pngRojo(640, 320);
    const resultado = await normalizarStickerABuffer(fuente, 'contain');

    expect(resultado.ok).toBe(true);
    expect(resultado.ancho).toBe(STICKER_PX);
    expect(resultado.alto).toBe(STICKER_PX);
    expect(resultado.buffer).toBeDefined();

    // Firma PNG + dimensiones 320×320 en el IHDR.
    const buffer = resultado.buffer as Buffer;
    expect(buffer.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(buffer.readUInt32BE(16)).toBe(STICKER_PX);
    expect(buffer.readUInt32BE(20)).toBe(STICKER_PX);

    // Contenido: centro rojo opaco; esquinas del letterbox transparentes.
    const verificada = await Jimp.read(buffer);
    expect(rgba(verificada, 160, 160)).toEqual([255, 0, 0, 255]);
    expect(rgba(verificada, 0, 0)[3]).toBe(0); // alpha 0 = transparente
    expect(rgba(verificada, 319, 319)[3]).toBe(0);
  });

  it('una fuente JPEG (sin alpha) también recibe letterbox transparente', async () => {
    const rojo = new Jimp({ width: 200, height: 400 });
    for (let i = 0; i < rojo.bitmap.data.length; i += 4) {
      rojo.bitmap.data[i] = 255;
      rojo.bitmap.data[i + 3] = 255;
    }
    const jpeg = await rojo.getBuffer('image/jpeg');
    const resultado = await normalizarStickerABuffer(jpeg, 'contain');
    expect(resultado.ok).toBe(true);
    const verificada = await Jimp.read(resultado.buffer as Buffer);
    // JPEG es con pérdida: el rojo del centro puede valer 254 en vez de 255.
    const [r, g, b] = rgba(verificada, 160, 160);
    expect(r).toBeGreaterThan(240);
    expect(g).toBeLessThan(20);
    expect(b).toBeLessThan(20);
    expect(rgba(verificada, 0, 0)[3]).toBe(0); // letterbox transparente
  });

  it('una fuente menor a 320×320 se amplia sin recortar', async () => {
    const fuente = await pngRojo(100, 50);
    const resultado = await normalizarStickerABuffer(fuente, 'contain');
    expect(resultado.ok).toBe(true);
    const verificada = await Jimp.read(resultado.buffer as Buffer);
    expect(verificada.width).toBe(STICKER_PX);
    expect(verificada.height).toBe(STICKER_PX);
    expect(rgba(verificada, 160, 160)).toEqual([255, 0, 0, 255]);
  });
});

describe('normalizarStickerABuffer: cover (centrado, sin bordes vacíos)', () => {
  it('rellena 320×320 recortando el excedente centrado', async () => {
    const fuente = await pngRojo(640, 320);
    const resultado = await normalizarStickerABuffer(fuente, 'cover');

    expect(resultado.ok).toBe(true);
    const verificada = await Jimp.read(resultado.buffer as Buffer);
    expect(verificada.width).toBe(STICKER_PX);
    expect(verificada.height).toBe(STICKER_PX);
    // Todo el lienzo queda cubierto (sin letterbox transparente).
    expect(rgba(verificada, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(rgba(verificada, 319, 319)).toEqual([255, 0, 0, 255]);
    expect(rgba(verificada, 160, 160)).toEqual([255, 0, 0, 255]);
  });

  it('el recorte es centrado: en una fuente mitad negra/mitad blanca queda la mitad de cada lado', async () => {
    // Fuente 640×320: mitad izquierda negra, mitad derecha blanca.
    const bandera = new Jimp({ width: 640, height: 320 });
    for (let y = 0; y < 320; y += 1) {
      for (let x = 0; x < 320; x += 1) {
        const offset = y * 640 * 4 + x * 4;
        bandera.bitmap.data[offset + 3] = 255; // negro opaco (RGB 0)
      }
      for (let x = 320; x < 640; x += 1) {
        const offset = y * 640 * 4 + x * 4;
        bandera.bitmap.data[offset] = 255; // blanco
        bandera.bitmap.data[offset + 1] = 255;
        bandera.bitmap.data[offset + 2] = 255;
        bandera.bitmap.data[offset + 3] = 255;
      }
    }
    const fuente = await bandera.getBuffer('image/png');
    const resultado = await normalizarStickerABuffer(fuente, 'cover');
    expect(resultado.ok).toBe(true);
    const verificada = await Jimp.read(resultado.buffer as Buffer);
    // Cover de 640×320 → escala 1 y recorte central de 320 px: quedan los
    // últimos 160 px de negro + los primeros 160 px de blanco.
    expect(rgba(verificada, 10, 160)[0]).toBe(0); // negro a la izquierda
    expect(rgba(verificada, 310, 160)[0]).toBe(255); // blanco a la derecha
  });
});

describe('normalizarStickerABuffer: fuentes inválidas (error por archivo, sin lanzar)', () => {
  it('buffer vacío o null devuelve motivo claro', async () => {
    expect((await normalizarStickerABuffer(null)).motivo).toContain('vacío');
    expect((await normalizarStickerABuffer(Buffer.alloc(0))).motivo).toContain('vacío');
  });

  it('buffer ilegible (no imagen) devuelve motivo de decodificación', async () => {
    const resultado = await normalizarStickerABuffer(Buffer.from('esto no es una imagen', 'utf8'));
    expect(resultado.ok).toBe(false);
    expect(resultado.motivo).toContain('decodificar');
    expect(resultado.buffer).toBeUndefined();
  });

  it('fuentes con lados mayores a 4096 px se rechazan (anti-picos de memoria)', async () => {
    const fuente = await pngRojo(STICKER_MAX_LADO + 500, 100);
    const resultado = await normalizarStickerABuffer(fuente, 'contain');
    expect(resultado.ok).toBe(false);
    expect(resultado.motivo).toContain('4096');
  });

  it('modo de encuadre desconocido devuelve motivo claro', async () => {
    const fuente = await pngRojo(320, 320);
    const resultado = await normalizarStickerABuffer(
      fuente,
      'diagonal' as unknown as 'contain',
    );
    expect(resultado.ok).toBe(false);
    expect(resultado.motivo).toContain('encuadre');
  });
});