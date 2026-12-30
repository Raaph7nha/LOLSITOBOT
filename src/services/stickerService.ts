import { Jimp } from 'jimp';
import { logger } from '../utils/logger.js';

/** Tipo de instancia de jimp 2.x (derivado de `Jimp.read`, sin imports extra). */
type ImagenJimp = Awaited<ReturnType<typeof Jimp.read>>;

/**
 * Normalización de stickers del panel de administración `/admin`: todo buffer
 * subido se convierte en un **PNG 320×320 centrado** antes de llamar a
 * `guild.stickers.create` (los stickers de Discord exigen exactamente esa
 * dimensión y formato PNG/APNG).
 *
 * Modos de encuadre:
 * - `contain` (por defecto): escala la imagen COMPLETA respetando la relación
 *   de aspecto y la centra en un lienzo 320×320 con fondo
 *   **transparente** — nunca recorta bordes.
 * - `cover`: escala para LLENAR el lienzo 320×320 y recorta el excedente
 *   centrado (sin bordes vacíos).
 *
 * Implementación sobre `jimp` (procesamiento puro JS, sin dependencias
 * nativas). Nota: el plugin `cover` de jimp 2.x devuelve un bitmap vacío con
 * fuentes reales, así que el modo `cover` se compone a mano (`contain`
 * escalado + `crop` centrado), comportamiento verificado con pruebas
 * unitarias.
 *
 * Tras normalizar se valida peso (≤ 512 KB, límite de Discord) y formato
 * (firma PNG + dimensiones 320×320). `normalizarStickerABuffer` NUNCA lanza:
 * cada fallo devuelve `{ ok: false, motivo }` para reportarlo POR ARCHIVO sin
 * abortar el lote.
 */

/** Modos de encuadre admitidos al normalizar un sticker. */
export type ModoEncuadreSticker = 'contain' | 'cover';

/** Lista de modos válidos (validación del payload del panel). */
export const MODOS_ENCUADRE_STICKER: readonly ModoEncuadreSticker[] = ['contain', 'cover'];

/** Dimensión objetivo del sticker de Discord (px). */
export const STICKER_PX = 320;

/** Lado máximo aceptado en la imagen de origen (px; anti-picos de memoria en Render). */
export const STICKER_MAX_LADO = 4096;

/** Peso máximo del sticker normalizado (límite de la API de Discord). */
export const STICKER_MAX_BYTES = 512 * 1024;

/** Resultado de normalizar un sticker (nunca lanza). */
export interface ResultadoNormalizacionSticker {
  ok: boolean;
  /** Motivo legible del fallo (para el resultado por archivo del lote). */
  motivo?: string;
  /** PNG 320×320 normalizado (solo si `ok`). */
  buffer?: Buffer;
  ancho?: number;
  alto?: number;
}

/** ¿El modo de encuadre es válido? */
export function esModoEncuadreSticker(valor: unknown): valor is ModoEncuadreSticker {
  return (
    typeof valor === 'string' &&
    (MODOS_ENCUADRE_STICKER as readonly string[]).includes(valor)
  );
}

/** Firma PNG (los stickers normalizados siempre salen como PNG). */
const FIRMA_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Verifica que el buffer sea un PNG 320×320 real (firma + chunk IHDR). */
function esPng320(buffer: Buffer): boolean {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(FIRMA_PNG)) return false;
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return false;
  return buffer.readUInt32BE(16) === STICKER_PX && buffer.readUInt32BE(20) === STICKER_PX;
}

/**
 * Normaliza el buffer de un sticker subido al panel a un **PNG 320×320
 * centrado** (ver tipos de arriba). Acepta cualquier fuente decodificable por
 * jimp (PNG, JPEG, WebP, GIF…): la salida SIEMPRE es PNG. Valida peso y
 * formato tras normalizar y devuelve el motivo de cada fallo (nunca lanza).
 */
export async function normalizarStickerABuffer(
  buffer: Buffer | null | undefined,
  modo: ModoEncuadreSticker = 'contain',
): Promise<ResultadoNormalizacionSticker> {
  if (!buffer || buffer.length === 0) {
    return { ok: false, motivo: 'El archivo está vacío.' };
  }
  if (!esModoEncuadreSticker(modo)) {
    return {
      ok: false,
      motivo: `Modo de encuadre desconocido ("${String(modo)}"): usa "contain" o "cover".`,
    };
  }

  // 1) Decodificación de la fuente (PNG, JPEG, WebP, GIF…).
  let imagen: ImagenJimp;
  try {
    imagen = await Jimp.read(buffer);
  } catch {
    return {
      ok: false,
      motivo: 'No se pudo decodificar la imagen: usa PNG, JPEG, WebP o GIF válido.',
    };
  }

  const { width, height } = imagen;
  if (width === 0 || height === 0) {
    return { ok: false, motivo: 'La imagen tiene dimensiones inválidas (0 px).' };
  }
  if (width > STICKER_MAX_LADO || height > STICKER_MAX_LADO) {
    return {
      ok: false,
      motivo: `La imagen mide ${width}×${height} px; el máximo es ${STICKER_MAX_LADO} px por lado.`,
    };
  }

  // 2) Encuadre a 320×320 centrado.
  try {
    if (modo === 'cover') {
      // Cover manual: `contain` al cuadro escalado (llena el lienzo sin
      // deformar) + `crop` centrado del excedente. El plugin `cover` de
      // jimp 2.x devuelve un bitmap vacío con fuentes reales (bug), por eso
      // la composición manual — verificada con pruebas unitarias.
      const escala = Math.max(STICKER_PX / width, STICKER_PX / height);
      const wNuevo = Math.max(STICKER_PX, Math.round(width * escala));
      const hNuevo = Math.max(STICKER_PX, Math.round(height * escala));
      imagen.contain({ w: wNuevo, h: hNuevo });
      imagen.crop({
        x: Math.round((imagen.width - STICKER_PX) / 2),
        y: Math.round((imagen.height - STICKER_PX) / 2),
        w: STICKER_PX,
        h: STICKER_PX,
      });
    } else {
      // Contain (por defecto): imagen completa centrada en lienzo 320×320 con
      // letterbox TRANSPARENTE (no recorta bordes). El letterbox de `contain`
      // de jimp 2.x no es transparente con fuentes JPEG (sin alpha), así que
      // se escala al cuadro ajustado (contain exacto, sin letterbox) y se
      // blittean manualmente las filas centradas sobre un lienzo
      // transparente — funciona igual para PNG/JPEG/WebP/GIF.
      const escala = Math.min(STICKER_PX / width, STICKER_PX / height);
      const wFinal = Math.max(1, Math.round(width * escala));
      const hFinal = Math.max(1, Math.round(height * escala));
      imagen.contain({ w: wFinal, h: hFinal });
      const lienzo = new Jimp({ width: STICKER_PX, height: STICKER_PX }); // transparente por defecto
      const offsetX = Math.round((STICKER_PX - wFinal) / 2);
      const offsetY = Math.round((STICKER_PX - hFinal) / 2);
      for (let y = 0; y < hFinal; y += 1) {
        const origen = y * wFinal * 4;
        const destino = (offsetY + y) * STICKER_PX * 4 + offsetX * 4;
        imagen.bitmap.data.copy(
          lienzo.bitmap.data,
          destino,
          origen,
          origen + wFinal * 4,
        );
      }
      imagen = lienzo;
    }

    // 3) Salida PNG + validación de peso y formato.
    const png = await imagen.getBuffer('image/png');
    if (png.length > STICKER_MAX_BYTES) {
      return {
        ok: false,
        motivo: `La imagen normalizada pesa ${Math.round(png.length / 1024)} KB; el límite de Discord es 512 KB (reduce la fuente o sube una versión más simple).`,
      };
    }
    if (!esPng320(png)) {
      return { ok: false, motivo: 'La normalización no produjo un PNG 320×320 válido.' };
    }
    return { ok: true, buffer: png, ancho: STICKER_PX, alto: STICKER_PX };
  } catch (error) {
    logger.warn('Falló la normalización de un sticker del panel de administración', { error });
    return { ok: false, motivo: 'No se pudo normalizar la imagen a 320×320.' };
  }
}
