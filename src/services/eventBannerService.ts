import type { AppConfig } from '../config/env.js';
import type { EventBannerCacheStore } from './cloudinaryService.js';
import { resolveEventBannerUrl } from './cloudinaryService.js';
import {
  buildEventBannerPrompt,
  generateEventBannerOutcome,
  isGeminiEnabled,
} from './geminiService.js';

/**
 * Pipeline unificado de banners IA de los eventos LOLSITO
 * (Gemini → Cloudinary → caché de `secure_url` en Neon `event_banners`):
 *
 * 1. `GEMINI_API_KEY` → banner horizontal con `GEMINI_IMAGE_MODEL` (estética
 *    oscura/neón de LIGOLEYEN, sin texto incrustado).
 * 2. Subida a Cloudinary (carpeta `ligoleyen/events`) con caché por SHA-256 del
 *    contenido: en Neon solo se guardan URLs (nunca base64/BYTEA).
 * 3. Resultado para el llamador:
 *    - `url`: aplicar `.setImage(secureUrl)` en el embed (persistirla y
 *      reutilizarla en recordatorios, sin nuevas llamadas a Gemini/Cloudinary).
 *    - `attachment`: sin credenciales de Cloudinary o subida fallida → adjuntar
 *      el buffer por única vez en Discord (fallback limpio).
 *    - `none`: sin IA o Gemini falló → publicar sin imagen.
 *
 * Emite diagnóstico explícito `[banner] …` vía console.info/console.warn (Render
 * captura ambos streams), para identificar al instante si la cuota de imagen de
 * Google AI Studio o Cloudinary falla. Los logs nunca rompen el fallback.
 */

export type EventBannerOutcome =
  | { kind: 'url'; secureUrl: string; publicId: string; fromCache: boolean }
  | { kind: 'attachment'; buffer: Buffer }
  | { kind: 'none' };

export interface EventBannerRequest {
  /** Título del evento (prompt del banner y hint del public_id). */
  title: string;
  /** Contexto adicional (descripción del admin), opcional. */
  detail?: string | null;
}

/**
 * Obtiene (o reutiliza de la caché `event_banners`) el banner del evento.
 * Nunca lanza: cada etapa captura sus errores y degrada a `attachment`/`none`.
 */
export async function getOrCreateEventBanner(
  config: AppConfig,
  request: EventBannerRequest,
  cache: EventBannerCacheStore | null,
): Promise<EventBannerOutcome> {
  // 1) Gemini: generación del banner (opcional; sin key se omite en silencio).
  if (!isGeminiEnabled(config)) {
    console.info('[banner] omitido: falta GEMINI_API_KEY');
    return { kind: 'none' };
  }

  const gemini = await generateEventBannerOutcome(
    config,
    buildEventBannerPrompt(request.title, request.detail),
  );
  if (!gemini.ok) {
    if (gemini.reason === 'no-image') {
      console.warn(
        `[banner] gemini falló: ${gemini.message}${
          gemini.blockReason ? ` (blockReason: ${gemini.blockReason})` : ''
        }`,
      );
    } else {
      const statusPart = gemini.status !== null ? `${gemini.status} ` : '';
      console.warn(`[banner] gemini falló: ${statusPart}${gemini.message}`);
    }
    return { kind: 'none' };
  }

  // 2) Cloudinary + caché Neon (`event_banners`): solo se persisten URLs.
  const buffer = Buffer.from(gemini.banner.base64, 'base64');
  const resolution = await resolveEventBannerUrl(buffer, request.title, cache);

  if (resolution.status === 'not-configured') {
    console.info(
      '[banner] cloudinary no configurado: se adjunta el buffer una vez a Discord (configura CLOUDINARY_* para hospedar banners)',
    );
    return { kind: 'attachment', buffer };
  }
  if (resolution.status === 'failed') {
    console.warn(`[banner] subida a cloudinary falló: ${resolution.message}`);
    return { kind: 'attachment', buffer };
  }

  // 3) Lista: el llamador aplica `.setImage(secureUrl)` en el embed.
  console.info(`[banner] listo: ${resolution.secureUrl}`);
  return {
    kind: 'url',
    secureUrl: resolution.secureUrl,
    publicId: resolution.publicId,
    fromCache: resolution.fromCache,
  };
}