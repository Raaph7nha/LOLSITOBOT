import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';

/**
 * Cloudinary — alojamiento de los banners generados por IA de LOLSITO.
 *
 * - Config opcional por env: `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` y
 *   `CLOUDINARY_API_SECRET`. Si falta alguna, el servicio se desactiva y el
 *   llamador hace fallback limpio (adjuntar el buffer por única vez en Discord
 *   o publicar sin imagen); ningún comando se rompe.
 * - `uploadEventBanner(buffer, publicIdHint)`: subida unsigned-safe con firma
 *   SHA-1 (`node:crypto`) contra `api.cloudinary.com/v1_1/{cloud}/image/upload`
 *   en la carpeta `ligoleyen/events`; devuelve `{ secureUrl, publicId }`.
 * - `deleteCloudinaryAsset(publicId)`: limpieza best effort (errores
 *   capturados silenciosamente, nunca lanza).
 * - `resolveEventBannerUrl(buffer, hint, cache)`: orquestador con caché en
 *   Neon (`event_banners`, clave = SHA-256 del contenido): nunca sube dos
 *   veces la misma imagen y en PostgreSQL solo viajan URLs —jamás base64 ni
 *   BYTEA—.
 */

/** Carpeta fija de Cloudinary para los banners de eventos. */
const BANNER_FOLDER = 'ligoleyen/events';

/** Carpeta de Cloudinary para las imágenes de los roast del canal de reportes. */
export const ROAST_IMAGE_FOLDER = 'ligoleyen/roasts';

/** Carpeta de Cloudinary para el fondo y el marco de la tarjeta de bienvenida. */
export const WELCOME_IMAGE_FOLDER = 'ligoleyen/welcome';

/** Presupuesto de tiempo de la subida del banner (ms). */
const UPLOAD_TIMEOUT_MS = 20_000;

/** Presupuesto de tiempo del borrado de assets (ms). */
const DELETE_TIMEOUT_MS = 10_000;

export interface CloudinaryUploadResult {
  secureUrl: string;
  publicId: string;
}

/** Resultado estructurado de la subida: éxito con datos o fallo con mensaje. */
export type CloudinaryUploadOutcome =
  | { ok: true; result: CloudinaryUploadResult }
  | { ok: false; message: string };

/**
 * Resultado del ciclo caché → subida:
 * - `resolved`: URL disponible (de caché o recién subida).
 * - `not-configured`: faltan credenciales CLOUDINARY_* (fallback del llamador).
 * - `failed`: la subida falló (mensaje para logs de diagnóstico).
 */
export type EventBannerResolution =
  | { status: 'resolved'; secureUrl: string; publicId: string; fromCache: boolean }
  | { status: 'not-configured' }
  | { status: 'failed'; message: string };

/**
 * Almacén de caché de URLs de banners (lo implementa `BotDatabase` sobre la
 * tabla `event_banners`). Se define aquí como interfaz mínima para acoplar el
 * servicio a la BD sin dependencias circulares.
 */
export interface EventBannerCacheStore {
  getEventBannerByHash(
    bannerHash: string,
  ): Promise<{ secureUrl: string; publicId: string } | null>;
  saveEventBanner(entry: {
    bannerHash: string;
    secureUrl: string;
    publicId: string;
  }): Promise<void>;
}

/** Lee la configuración de Cloudinary desde `process.env`; null si falta algo. */
function readCloudinaryConfig(): {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
} | null {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
  if (!cloudName || !apiKey || !apiSecret) return null;
  return { cloudName, apiKey, apiSecret };
}

/** True si Cloudinary está completamente configurado por env. */
export function isCloudinaryConfigured(): boolean {
  return readCloudinaryConfig() !== null;
}

/** Hash SHA-256 (hex) del contenido de la imagen: clave de deduplicación. */
export function computeBannerHash(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** `título` → slug seguro para `public_id` (sin acentos, solo a-z0-9-). */
function slugify(hint: string): string {
  return hint
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/** `public_id` único: slug del hint + prefijo del hash de contenido. */
export function buildBannerPublicId(publicIdHint: string, contentHash: string): string {
  const slug = slugify(publicIdHint) || 'banner';
  return `${slug}-${contentHash.slice(0, 8)}`;
}

/**
 * Firma SHA-1 de Cloudinary: ordena los parámetros por clave, los concatena
 * como `k=v&k=v` y hashea `queryString + apiSecret`. (Se firman todos los
 * parámetros salvo `file`, `resource_type`, `cloud_name` y `api_key`.)
 */
function buildCloudinarySignature(
  params: Record<string, string>,
  apiSecret: string,
): string {
  const queryString = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  return createHash('sha1').update(queryString + apiSecret).digest('hex');
}

/**
 * Sube el banner a Cloudinary (`image/upload`) con firma SHA-1. La carpeta es
 * `ligoleyen/events` por defecto; el roastService pasa `ligoleyen/roasts`.
 * Devuelve `{ ok: true, result: { secureUrl, publicId } }` o
 * `{ ok: false, message }` si faltan credenciales o la subida falla (HTTP !=
 * 2xx, timeout o error de red — logueado también como WARN). Nunca lanza.
 */
export async function uploadEventBanner(
  buffer: Buffer,
  publicIdHint: string,
  folder: string = BANNER_FOLDER,
): Promise<CloudinaryUploadOutcome> {
  const config = readCloudinaryConfig();
  if (!config) {
    return { ok: false, message: 'faltan CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET' };
  }

  const contentHash = computeBannerHash(buffer);
  const publicId = buildBannerPublicId(publicIdHint, contentHash);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = buildCloudinarySignature(
    { folder, public_id: publicId, timestamp },
    config.apiSecret,
  );

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: 'image/png' }), 'banner.png');
  form.append('api_key', config.apiKey);
  form.append('timestamp', timestamp);
  form.append('folder', folder);
  form.append('public_id', publicId);
  form.append('signature', signature);

  try {
    const response = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`,
      { method: 'POST', body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) },
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      logger.warn('Cloudinary rechazó la subida del banner del evento', {
        status: response.status,
        detail,
      });
      return {
        ok: false,
        message: `HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      };
    }
    const data = (await response.json()) as { secure_url?: string; public_id?: string };
    if (!data.secure_url || !data.public_id) {
      logger.warn('Cloudinary respondió sin secure_url/public_id', {});
      return { ok: false, message: 'la respuesta no trajo secure_url/public_id' };
    }
    logger.info('Banner del evento subido a Cloudinary', {
      publicId: data.public_id,
      folder,
    });
    return {
      ok: true,
      result: { secureUrl: data.secure_url, publicId: data.public_id },
    };
  } catch (error) {
    logger.warn('No se pudo subir el banner del evento a Cloudinary', { error });
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Sube una imagen de la tarjeta de bienvenida (fondo o marco) a Cloudinary
 * (`image/upload`, carpeta `ligoleyen/welcome`) con firma SHA-1 y el MIME real
 * del archivo (png/jpeg/webp/gif). Misma contractura que `uploadEventBanner`:
 * devuelve `{ ok: false, message }` si faltan credenciales o la subida falla y
 * NUNCA lanza (el llamador degrada a URL manual o pide configurar CLOUDINARY_*).
 */
export async function uploadWelcomeImage(
  buffer: Buffer,
  publicIdHint: string,
  mime: string,
): Promise<CloudinaryUploadOutcome> {
  const config = readCloudinaryConfig();
  if (!config) {
    return { ok: false, message: 'faltan CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET' };
  }

  const contentHash = computeBannerHash(buffer);
  const publicId = buildBannerPublicId(publicIdHint, contentHash);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = buildCloudinarySignature(
    { folder: WELCOME_IMAGE_FOLDER, public_id: publicId, timestamp },
    config.apiSecret,
  );

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), 'imagen');
  form.append('api_key', config.apiKey);
  form.append('timestamp', timestamp);
  form.append('folder', WELCOME_IMAGE_FOLDER);
  form.append('public_id', publicId);
  form.append('signature', signature);

  try {
    const response = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`,
      { method: 'POST', body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) },
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      logger.warn('Cloudinary rechazó la subida de la imagen de bienvenida', {
        status: response.status,
        detail,
      });
      return {
        ok: false,
        message: `HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      };
    }
    const data = (await response.json()) as { secure_url?: string; public_id?: string };
    if (!data.secure_url || !data.public_id) {
      logger.warn('Cloudinary respondió sin secure_url/public_id (imagen de bienvenida)', {});
      return { ok: false, message: 'la respuesta no trajo secure_url/public_id' };
    }
    logger.info('Imagen de bienvenida subida a Cloudinary', {
      publicId: data.public_id,
      folder: WELCOME_IMAGE_FOLDER,
    });
    return {
      ok: true,
      result: { secureUrl: data.secure_url, publicId: data.public_id },
    };
  } catch (error) {
    logger.warn('No se pudo subir la imagen de bienvenida a Cloudinary', { error });
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Elimina un asset de Cloudinary (`image/destroy`). Limpieza best effort:
 * cualquier error (config faltante, HTTP, red) se captura silenciosamente y la
 * función nunca lanza.
 */
export async function deleteCloudinaryAsset(publicId: string): Promise<void> {
  const config = readCloudinaryConfig();
  if (!config || !publicId) return;

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = buildCloudinarySignature(
    { public_id: publicId, timestamp },
    config.apiSecret,
  );

  const form = new FormData();
  form.append('public_id', publicId);
  form.append('api_key', config.apiKey);
  form.append('timestamp', timestamp);
  form.append('signature', signature);

  try {
    await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/destroy`,
      { method: 'POST', body: form, signal: AbortSignal.timeout(DELETE_TIMEOUT_MS) },
    );
    // Respuesta no-2xx y errores de red: silenciosos por diseño (best effort).
  } catch {
    // Capturado silenciosamente: la limpieza jamás rompe el flujo llamador.
  }
}

/**
 * Orquesta el ciclo de vida del banner con caché en Neon:
 *
 * 1. SHA-256 del contenido → si `event_banners` ya tiene esa hash, reutiliza
 *    su `secure_url`/`public_id` (`status: 'resolved'`, `fromCache: true`).
 * 2. Sin config de Cloudinary → `status: 'not-configured'`: el llamador decide
 *    el fallback limpio (adjuntar el buffer por única vez en Discord o
 *    publicar sin imagen).
 * 3. Sube a Cloudinary y guarda SOLO la URL y el public_id en la caché (nunca
 *    base64/BYTEA): `status: 'resolved'` con la URL, o `status: 'failed'` con
 *    el mensaje del error (para los logs `[banner] subida a cloudinary falló`).
 */
export async function resolveEventBannerUrl(
  buffer: Buffer,
  publicIdHint: string,
  cache: EventBannerCacheStore | null,
): Promise<EventBannerResolution> {
  const bannerHash = computeBannerHash(buffer);

  // 1) Caché: misma imagen ya alojada → reutilizar URL/public_id.
  if (cache) {
    try {
      const cached = await cache.getEventBannerByHash(bannerHash);
      if (cached) {
        return {
          status: 'resolved',
          secureUrl: cached.secureUrl,
          publicId: cached.publicId,
          fromCache: true,
        };
      }
    } catch (error) {
      logger.debug('Fallo al leer la caché de banners en Neon (se continúa)', { error });
    }
  }

  // 2) Sin Cloudinary configurado → fallback del llamador (adjunto único).
  if (!isCloudinaryConfigured()) return { status: 'not-configured' };

  // 3) Subida real + persistencia de la URL (best effort).
  const uploaded = await uploadEventBanner(buffer, publicIdHint);
  if (!uploaded.ok) return { status: 'failed', message: uploaded.message };

  if (cache) {
    try {
      await cache.saveEventBanner({
        bannerHash,
        secureUrl: uploaded.result.secureUrl,
        publicId: uploaded.result.publicId,
      });
    } catch (error) {
      logger.debug('Fallo al cachear la URL del banner en Neon (se continúa)', { error });
    }
  }
  return {
    status: 'resolved',
    secureUrl: uploaded.result.secureUrl,
    publicId: uploaded.result.publicId,
    fromCache: false,
  };
}
