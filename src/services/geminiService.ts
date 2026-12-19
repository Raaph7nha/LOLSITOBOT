import type { AppConfig } from '../config/env.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/**
 * Google AI Studio (Gemini API) — integración opcional de LOLSITO.
 *
 * - Sin `GEMINI_API_KEY` la IA queda desactivada silenciosamente: todas las
 *   funciones devuelven null y ningún comando se rompe (los eventos se
 *   publican igual que siempre).
 * - Banners: `GEMINI_IMAGE_MODEL` vía `generateContent` pidiendo la respuesta
 *   con imagen base64 (`inlineData`); estética oscura/neón de LIGOLEYEN y sin
 *   texto incrustado (evita letras deformadas).
 * - Copy: `GEMINI_TEXT_MODEL` para descripciones cortas y épicas de anuncios.
 * - Todas las llamadas son best effort con presupuesto de 12 s por petición:
 *   los errores de cuota/billing (403/429), los timeouts (>12 s) y cualquier
 *   otro fallo se capturan con WARN y el llamador continúa sin IA.
 */

/** Base REST de Google AI Studio (Generative Language API v1beta). */
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/** Presupuesto de tiempo por petición a Google AI Studio (ms). */
const GEMINI_TIMEOUT_MS = 12_000;

/** Longitud máxima del copy generado (coherente con la opción `descripcion`). */
const MAX_COPY_LENGTH = 500;

export interface GeneratedBanner {
  /** Imagen en base64 (sin prefijo `data:`). */
  base64: string;
  mimeType: string;
}

export interface EventCopyRequest {
  /** Título del evento. */
  title: string;
  /** Qué se anuncia (p. ej. "Clash", "evento personalizado", "torneo 1v1"). */
  kindLabel: string;
  /** Inicio legible (p. ej. "20/12/2026 21:00"); opcional. */
  startsAtLabel?: string | null;
  /** Contexto extra dado por el admin (si lo hay). */
  hint?: string | null;
}

/** True si Google AI Studio está configurado (`GEMINI_API_KEY` presente). */
export function isGeminiEnabled(config: AppConfig): boolean {
  return config.geminiApiKey !== null;
}

/** Error con el estado HTTP que devolvió la API de Gemini. */
class GeminiApiError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`Google AI Studio respondió ${status}${detail ? `: ${detail}` : ''}`);
    this.name = 'GeminiApiError';
    this.status = status;
  }
}

interface GeminiInlineData {
  mimeType?: string;
  data?: string;
}

interface GeminiPart {
  text?: string;
  inlineData?: GeminiInlineData;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
}

/** POST a `models/{model}:generateContent` con timeout de 12 s; lanza si HTTP != 2xx. */
async function callGenerateContent(
  config: AppConfig,
  model: string,
  body: unknown,
): Promise<GeminiGenerateContentResponse> {
  const url = `${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.geminiApiKey ?? '',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = truncate(await response.text().catch(() => ''), 300);
    throw new GeminiApiError(response.status, detail);
  }
  return (await response.json()) as GeminiGenerateContentResponse;
}

/** WARN específico según el tipo de fallo (cuota/billing, timeout u otro). */
function logGeminiFailure(kind: 'banner' | 'copy', model: string, error: unknown): void {
  if (error instanceof GeminiApiError && (error.status === 403 || error.status === 429)) {
    logger.warn(
      `Google AI Studio rechazó la generación del ${kind} (cuota/billing ${error.status}); se continúa sin IA`,
      { model, status: error.status },
    );
    return;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    logger.warn(`Timeout (>12s) de Google AI Studio al generar el ${kind}; se continúa sin IA`, {
      model,
    });
    return;
  }
  logger.warn(`No se pudo generar el ${kind} con Google AI Studio; se continúa sin IA`, {
    model,
    error,
  });
}

function extractInlineImage(data: GeminiGenerateContentResponse): GeminiInlineData | null {
  for (const candidate of data.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (part.inlineData?.data) return part.inlineData;
    }
  }
  return null;
}

function extractText(data: GeminiGenerateContentResponse): string {
  const parts: string[] = [];
  for (const candidate of data.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (part.text) parts.push(part.text);
    }
  }
  return parts.join('').trim();
}

/**
 * Prompt del banner horizontal: estética oscura/neón de LIGOLEYEN con prohibición
 * estricta de texto incrustado (las letras deformadas arruinan el arte).
 */
export function buildEventBannerPrompt(title: string, detail?: string | null): string {
  const detailLine = detail?.trim() ? ` Context: ${truncate(detail.trim(), 200)}.` : '';
  return (
    'Create a wide horizontal esports event banner (16:9 aspect ratio) for the ' +
    'League of Legends Discord community "LIGOLEYEN". ' +
    `Event: "${truncate(title.trim(), 100)}".${detailLine} ` +
    'Style: dark and moody atmosphere with vibrant neon accents (electric blue, ' +
    'violet and magenta glows), Summoner\'s Rift / cosmic rift scenery, dramatic rim ' +
    'lighting, epic high-detail digital painting, League of Legends key-art vibe. ' +
    'STRICT RULE: absolutely no text, no letters, no words, no numbers, no logos, no ' +
    'watermarks and no UI elements anywhere in the image; pure artwork only.'
  );
}

function buildCopyPrompt(request: EventCopyRequest): string {
  const lines = [
    'Eres el creador de contenido del servidor de Discord de League of Legends "LIGOLEYEN".',
    `Escribe una descripción CORTA y ÉPICA en español (máximo 2 frases, unas 40 palabras) para el anuncio de este ${request.kindLabel}.`,
    `Título del evento: "${truncate(request.title.trim(), 100)}".`,
  ];
  if (request.startsAtLabel) {
    lines.push(`Inicio: ${request.startsAtLabel} (hora Colombia).`);
  }
  if (request.hint?.trim()) {
    lines.push(`Contexto añadido por el admin: ${truncate(request.hint.trim(), 200)}.`);
  }
  lines.push(
    'Tono: épico, motivador y de comunidad gamer. Responde SOLO con la descripción, sin comillas, sin markdown, sin títulos y sin mencionar que fue generada por IA.',
  );
  return lines.join(' ');
}

/**
 * Genera el banner del evento con `GEMINI_IMAGE_MODEL` (`generateContent` +
 * `responseModalities: IMAGE` → parte `inlineData` con la imagen base64).
 * Nunca lanza: sin API key, o ante cuota/billing (403/429), timeout (>12 s) u
 * otro error, loguea WARN y devuelve null (el anuncio se publica sin imagen).
 */
export async function generateEventBanner(
  config: AppConfig,
  prompt: string,
): Promise<GeneratedBanner | null> {
  const outcome = await generateEventBannerOutcome(config, prompt);
  if (outcome.ok) {
    logger.info('Banner de evento generado con Google AI Studio', {
      model: config.geminiImageModel,
      mimeType: outcome.banner.mimeType,
    });
    return outcome.banner;
  }
  // Mismos WARN históricos del wrapper simple (el orquestador de alto nivel
  // emite además sus propios logs `[banner]` vía console).
  if (outcome.reason === 'disabled') return null;
  if (outcome.reason === 'no-image') {
    logger.warn('Google AI Studio no devolvió imagen (inlineData) para el banner', {
      model: config.geminiImageModel,
      blockReason: outcome.blockReason ?? null,
    });
    return null;
  }
  logGeminiFailure('banner', config.geminiImageModel, outcome.error);
  return null;
}

/**
 * Variante estructurada de `generateEventBanner`: devuelve el motivo del fallo
 * (API key ausente, respuesta sin imagen, HTTP/status, timeout u otro error)
 * para que los orquestadores emitan logs de diagnóstico explícitos
 * (`[banner] gemini failed: <status/message>`) sin parsear mensajes.
 */
export type GeminiBannerOutcome =
  | { ok: true; banner: GeneratedBanner }
  | {
      ok: false;
      /** 'disabled' = sin GEMINI_API_KEY; 'no-image' = sin inlineData; 'error' = fallo API/red. */
      reason: 'disabled' | 'no-image' | 'error';
      status: number | null;
      message: string;
      blockReason?: string | null;
      /** Error original (solo cuando reason = 'error'). */
      error?: unknown;
    };

/**
 * Genera el banner con `GEMINI_IMAGE_MODEL` (`generateContent` +
 * `responseModalities: IMAGE` → parte `inlineData` con la imagen base64).
 * Nunca lanza: devuelve el fallo estructurado (status, mensaje, error
 * original) para diagnóstico.
 */
export async function generateEventBannerOutcome(
  config: AppConfig,
  prompt: string,
): Promise<GeminiBannerOutcome> {
  if (!isGeminiEnabled(config)) {
    return { ok: false, reason: 'disabled', status: null, message: 'GEMINI_API_KEY no configurada' };
  }

  try {
    const contents = [{ role: 'user', parts: [{ text: prompt }] }];
    let data: GeminiGenerateContentResponse;
    try {
      data = await callGenerateContent(config, config.geminiImageModel, {
        contents,
        generationConfig: {
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: { aspectRatio: '16:9' },
        },
      });
    } catch (error) {
      // Algunos despliegues rechazan `imageConfig` (400): reintenta pidiendo
      // solo la imagen vía `responseModalities` (el modelo responde 1:1).
      if (!(error instanceof GeminiApiError) || error.status !== 400) throw error;
      data = await callGenerateContent(config, config.geminiImageModel, {
        contents,
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
      });
    }

    const image = extractInlineImage(data);
    if (!image?.data) {
      return {
        ok: false,
        reason: 'no-image',
        status: null,
        message: 'la respuesta no trajo imagen inlineData',
        blockReason: data.promptFeedback?.blockReason ?? null,
      };
    }
    return {
      ok: true,
      banner: { base64: image.data, mimeType: image.mimeType ?? 'image/png' },
    };
  } catch (error) {
    if (error instanceof GeminiApiError) {
      return { ok: false, reason: 'error', status: error.status, message: error.message, error };
    }
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return {
        ok: false,
        reason: 'error',
        status: null,
        message: `timeout tras ${Math.round(GEMINI_TIMEOUT_MS / 1000)}s`,
        error,
      };
    }
    return {
      ok: false,
      reason: 'error',
      status: null,
      message: error instanceof Error ? error.message : String(error),
      error,
    };
  }
}

/**
 * Redacta una descripción corta y épica con `GEMINI_TEXT_MODEL`. Nunca lanza:
 * sin API key o ante cualquier fallo loguea WARN y devuelve null (el evento se
 * publica con la descripción original o sin ella).
 */
export async function generateEventCopy(
  config: AppConfig,
  request: EventCopyRequest,
): Promise<string | null> {
  if (!isGeminiEnabled(config)) return null;

  try {
    const data = await callGenerateContent(config, config.geminiTextModel, {
      contents: [{ role: 'user', parts: [{ text: buildCopyPrompt(request) }] }],
      generationConfig: { temperature: 0.8 },
    });
    const text = extractText(data);
    if (!text) {
      logger.warn('Google AI Studio devolvió copy vacío para el evento', {
        model: config.geminiTextModel,
        blockReason: data.promptFeedback?.blockReason ?? null,
      });
      return null;
    }
    return truncate(text, MAX_COPY_LENGTH);
  } catch (error) {
    logGeminiFailure('copy', config.geminiTextModel, error);
    return null;
  }
}