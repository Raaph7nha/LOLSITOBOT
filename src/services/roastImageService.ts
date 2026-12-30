import { logger } from '../utils/logger.js';
import { ROAST_IMAGE_FOLDER, uploadEventBanner } from './cloudinaryService.js';
import type { EventBannerCacheStore } from './cloudinaryService.js';
import type { DdragonService } from './ddragonService.js';
import {
  construirPromptCronicaLoL,
  sanitizarPromptParaLog,
} from './imagePromptBuilder.js';

/**
 * Imagen temática del campeón para cada comentario sarcástico del canal de
 * reportes LOLSITO, reutilizando el pipeline de banners (caché `event_banners`
 * en Neon + subida a Cloudinary) con este orden de prioridad:
 *
 * 1. Caché Neon (`event_banners`) con `banner_hash = 'roast:' +
 *    championName.toLowerCase() + ':' + triggerType`: si existe, se devuelve su
 *    `secure_url` de Cloudinary al instante (`[banner] cache hit`).
 * 2. Cloudflare Workers AI — EXCLUSIVAMENTE modelos de imagen de Cloudflare
 *    (los modelos de imagen de Gemini `GEMINI_IMAGE_MODEL` NO se usan para
 *    crónicas ni roasts): modelo principal
 *    `@cf/black-forest-labs/flux-2-dev` (override `CLOUDFLARE_IMAGE_MODEL`) y,
 *    si falla o devuelve una respuesta inválida, fallback automático
 *    `@cf/leonardo/phoenix-1.0` (con `negative_prompt` anti-texto). POST a
 *    `https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/{model}`
 *    con `Authorization: Bearer {token}`: el modelo principal recibe
 *    `{ prompt, steps: 4 }` (si devuelve 400, un único reintento con solo
 *    `{ prompt }`) y phoenix recibe `{ prompt, negative_prompt }`.
 *    Se aceptan respuestas binarias (`image/png`/`image/jpeg` →
 *    `arrayBuffer()` → Buffer) y JSON (`{ result: { image: "<base64>" } }`),
 *    SIEMPRE validadas con `esBufferImagenValida` (tamaño mínimo + bytes
 *    mágicos PNG/JPEG): un buffer inválido cuenta como fallo del modelo y
 *    dispara el fallback automático.
 *    El buffer se sube a Cloudinary (carpeta `ligoleyen/roasts`) y en Neon solo
 *    se guardan `secure_url` y `public_id` (nunca base64/BYTEA).
 *    Si AMBOS modelos fallan se loguea el error (`[banner] ambos modelos …`)
 *    y se continúa el orden de fallbacks: NUNCA se publica una portada vacía.
 * 3. Fallback garantizado: splash art oficial de Riot Data Dragon
 *    (`https://ddragon.leagueoflegends.com/cdn/img/champion/splash/{key}_0.jpg`)
 *    normalizando nombres especiales (`Wukong` → `MonkeyKing`,
 *    `Renata Glasc` → `Renata`, sin espacios ni apóstrofes): TODOS los posts
 *    llevan imagen del campeón.
 *
 * Logs `[roast]` / `[banner] …` vía console (Render captura ambos streams) para
 * diagnosticar cuota, configuración y fallbacks. Ninguna etapa lanza: el
 * fallback final siempre produce una URL válida.
 */

/**
 * Modelo PRINCIPAL de Cloudflare Workers AI para crónicas y roasts
 * (override: `CLOUDFLARE_IMAGE_MODEL`). Este pipeline NO usa modelos de imagen
 * de Gemini: la generación es exclusivamente de Cloudflare Workers AI.
 */
const DEFAULT_CF_IMAGE_MODEL = '@cf/black-forest-labs/flux-2-dev';

/**
 * Fallback automático de Cloudflare Workers AI: se intenta cuando el modelo
 * principal falla o devuelve una respuesta inválida. Toda invocación de este
 * modelo lleva `negative_prompt` anti-texto (`PHOENIX_NEGATIVE_PROMPT`).
 */
export const CF_FALLBACK_IMAGE_MODEL = '@cf/leonardo/phoenix-1.0';

/**
 * `negative_prompt` obligatorio al invocar `@cf/leonardo/phoenix-1.0`: bloquea
 * texto tipográfico, watermarks, firmas, logos, marcas, HUD, marcadores, UI y
 * deformaciones (cero artefactos de texto inventado tipo `VALMANT`, `MigAnt`,
 * `SUMMAIT`).
 */
export const PHOENIX_NEGATIVE_PROMPT =
  'text, typography, letters, words, watermark, signature, logo, brand name, HUD, scoreboard, UI overlay, blurry, deformed, extra limbs';

/** Presupuesto de tiempo de la generación en Cloudflare Workers AI (ms). */
const CF_TIMEOUT_MS = 25_000;

/** Tamaño mínimo aceptable de una imagen generada (evita cuadros vacíos o buffers corruptos). */
const MIN_IMAGE_BYTES = 1024;

/** Longitud máxima del prompt enviado a Workers AI (caracteres limpios). */
const CF_PROMPT_MAX_LEN = 500;

/** Prompt de respaldo cuando el sanitizado queda vacío (nunca se envía prompt vacío). */
const FALLBACK_CF_PROMPT =
  'Epic cinematic dark fantasy digital painting of a legendary champion, dramatic lighting, painterly key art quality, pure character artwork';

/** Base de los splash arts oficiales de Riot Data Dragon. */
const DDRAGON_SPLASH_BASE = 'https://ddragon.leagueoflegends.com/cdn/img/champion/splash';

/**
 * Nombres especiales que no coinciden con el `id` de Data Dragon tras una
 * normalización simple (sin espacios/apóstrofes): se mapean explícitamente.
 */
const SPECIAL_SPLASH_KEYS: Record<string, string> = {
  wukong: 'MonkeyKing',
  renataglasc: 'Renata',
  kaisa: 'Kaisa',
};

export interface CloudflareImageConfig {
  accountId: string;
  apiToken: string;
  model: string;
}

export interface RoastImageRequest {
  /** Nombre del campeón (el del catálogo local, p. ej. en español). */
  championName: string;
  /** Champion id de Riot (para resolver el splash por catálogo cuando exista). */
  championId: number | null;
  /** Trigger del roast (`carry_mvp`, `solo_grind`, …): parte de la clave de caché. */
  triggerType: string;
  /** Victoria (MVP) o derrota (SoloQ/tilt): cambia el prompt de la ilustración. */
  win: boolean;
  /** Contexto extra del prompt (KDA, racha, etc.). */
  contextHint?: string | null;
  /**
   * `imagePrompt` en inglés (35–55 palabras) generado por Gemini
   * (`generateRoastContent`) con la descripción oficial del campeón: si viene,
   * es el prompt enviado a Cloudflare Workers AI (tiene prioridad sobre el
   * prompt local `buildRoastImagePrompt`); null/undefined = prompt local.
   */
  imagePrompt?: string | null;
  ddragon: DdragonService;
  /** Caché `event_banners` (lo implementa `BotDatabase`); null = sin caché. */
  cache: EventBannerCacheStore | null;
}

export interface RoastImageResult {
  imageUrl: string;
  /** Origen de la imagen: caché Neon, Cloudflare+Cloudinary o Data Dragon. */
  source: 'cache' | 'cloudflare' | 'datadragon';
}

/** Lee la configuración de Cloudflare Workers AI; null si falta cuenta o token. */
export function readCloudflareImageConfig(): CloudflareImageConfig | null {
  // `.trim()` en las tres variables: evita espacios ocultos/newlines copiados
  // en Render que rompen la URL y el header Authorization (causa típica de 400/401).
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) return null;
  return {
    accountId,
    apiToken,
    model: process.env.CLOUDFLARE_IMAGE_MODEL?.trim() || DEFAULT_CF_IMAGE_MODEL,
  };
}

/**
 * Sanitiza el prompt para Workers AI: colapsa saltos de línea/espacios múltiples,
 * elimina caracteres no ASCII y puntuación tipográfica (em dashes, comillas
 * curvas…) que confunden al modelo, y lo recorta a `CF_PROMPT_MAX_LEN` (500)
 * caracteres limpios en inglés descriptivo. Nunca devuelve vacío: si el
 * resultado queda vacío, se usa el prompt de respaldo.
 */
export function sanitizeImagePrompt(rawPrompt: string): string {
  const cleaned = rawPrompt
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^A-Za-z0-9 ,.'":;!?()\-\/]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return FALLBACK_CF_PROMPT;
  return cleaned.slice(0, CF_PROMPT_MAX_LEN).trimEnd();
}

/** Clave de caché determinista: `roast:{campeon}:{trigger}` (minúsculas). */
export function roastBannerHash(championName: string, triggerType: string): string {
  return `roast:${championName.toLowerCase()}:${triggerType}`;
}

/**
 * Normaliza un nombre de campeón a la `key` del splash de Data Dragon: sin
 * espacios ni apóstrofes y con los casos especiales (`Wukong` → `MonkeyKing`,
 * `Renata Glasc` → `Renata`).
 */
export function normalizeChampionSplashKey(championName: string): string {
  const compact = championName.toLowerCase().replace(/[^a-z]/g, '');
  const special = SPECIAL_SPLASH_KEYS[compact];
  if (special) return special;
  return championName.replace(/[^A-Za-z]/g, '');
}

/** URL del splash art oficial de Data Dragon para una `key` de campeón. */
export function dataDragonSplashUrl(championKey: string): string {
  return `${DDRAGON_SPLASH_BASE}/${championKey}_0.jpg`;
}

/**
 * Prompt de la ilustración épica/dramática del campeón, CENTRADO EN EL
 * PERSONAJE REAL (último recurso local cuando ni Gemini ni el llamador
 * entregaron `imagePrompt`). Delega en el builder MODULAR
 * `construirPromptCronicaLoL` (`services/imagePromptBuilder.ts`): identidad
 * exacta del campeón, escena (resultado del prompt), estética Runaterra/
 * Hextech, composición limpia y reglas negativas explícitas anti-alucinación
 * (sin cuernos/colas extra ni fusión con otros campeones).
 *
 * REGLA ANTI-TEXTO AL FRENTE: el prompt INICIA con la prohibición estricta
 * (`ANTI_TEXT_RULE` de `geminiService`) para sobrevivir a la truncación a 500
 * caracteres de `sanitizeImagePrompt`. NO nombra el juego ni mapas (cero
 * artefactos de texto inventado tipo `VALMANT`, `MigAnt`, `SUMMAIT`): los
 * datos exactos de la partida viajan en el embed de la tarjeta, no en la
 * imagen.
 *
 * Los datos exactos de la partida (K/D/A, racha, etc.) viajan en el embed
 * de la tarjeta, NO en la imagen.
 */
export function buildRoastImagePrompt(
  championName: string,
  win: boolean,
  contextHint?: string | null,
): string {
  return construirPromptCronicaLoL({
    championName,
    resultado: win ? 'victoria' : 'derrota',
    contextHint,
  });
}

/**
 * Valida que un buffer generado sea una imagen real: tamaño mínimo
 * (`MIN_IMAGE_BYTES`) y bytes mágicos PNG/JPEG. Un buffer inválido (vacío,
 * corrupto o contenido que no es imagen) cuenta como FALLO del modelo:
 * dispara el fallback automático y evita subir "cuadros vacíos" a Cloudinary
 * o abrir hilos sin portada en los foros de crónicas. Compartido por el
 * pipeline de LoL (roasts) y el de crónicas de VALORANT.
 */
export function esBufferImagenValida(buffer: Buffer | null): buffer is Buffer {
  if (!buffer || buffer.length < MIN_IMAGE_BYTES) return false;
  const esPng =
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const esJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  return esPng || esJpeg;
}

/**
 * Extrae la imagen de una respuesta exitosa de Workers AI (binaria o JSON
 * base64) y la VALIDA con `esBufferImagenValida` (tamaño mínimo + bytes
 * mágicos PNG/JPEG): una respuesta cuyo contenido no es imagen se trata como
 * fallo del modelo (null) para que `generateWithCloudflare` intente el
 * fallback automático en vez de subir un cuadro vacío.
 */
async function parseWorkersAiImage(response: Response, model: string): Promise<Buffer | null> {
  const contentType = response.headers.get('content-type') ?? '';
  let buffer: Buffer | null = null;

  if (contentType.startsWith('image/')) {
    const arrayBuffer = await response.arrayBuffer();
    buffer = Buffer.from(arrayBuffer);
  } else {
    const data = (await response.json().catch(() => null)) as
      | { result?: { image?: string }; errors?: unknown }
      | null;
    const base64 = data?.result?.image;
    if (typeof base64 === 'string' && base64.length > 0) {
      buffer = Buffer.from(base64, 'base64');
    }
  }

  const longitud = buffer?.length ?? 0;
  if (!esBufferImagenValida(buffer)) {
    console.warn(
      `[banner] ${model} respondió sin imagen utilizable (vacía, muy pequeña o no PNG/JPEG; ${longitud} bytes)`,
    );
    return null;
  }

  return buffer;
}

/**
 * Intenta UN modelo de Cloudflare Workers AI con su body específico. El
 * modelo principal recibe `{ prompt, steps: 4 }` y, si devuelve 400, un único
 * reintento con solo `{ prompt }` (compatibilidad con variantes de Flux);
 * phoenix recibe `{ prompt, negative_prompt: PHOENIX_NEGATIVE_PROMPT }` con el
 * mismo reintento de compatibilidad. Antes del fallback loguea el detalle
 * exacto del error (`[banner] cloudflare error {status} ({model}): {body}`,
 * primeros 400 chars). Devuelve el Buffer validado o null (4xx/5xx, cuota,
 * respuesta inválida o error de red): nunca lanza.
 */
async function intentarModeloCloudflare(
  config: CloudflareImageConfig,
  model: string,
  prompt: string,
  bodyExtra: Record<string, unknown>,
): Promise<Buffer | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/ai/run/${model}`;
  const headers = {
    Authorization: `Bearer ${config.apiToken}`,
    'Content-Type': 'application/json',
  };
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt, ...bodyExtra }),
      signal: AbortSignal.timeout(CF_TIMEOUT_MS),
    });
    if (!response.ok) {
      // Log del detalle exacto antes del fallback (402/429 = créditos/cuota agotada).
      const errBody = await response.text().catch(() => '');
      console.warn(`[banner] cloudflare error ${response.status} (${model}): ${errBody.slice(0, 400)}`);
      // 400: el modelo puede rechazar campos extra (`steps`/`negative_prompt`) →
      // un único reintento con el body mínimo `{ prompt }`.
      if (response.status === 400) {
        const retryResponse = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ prompt }),
          signal: AbortSignal.timeout(CF_TIMEOUT_MS),
        });
        if (retryResponse.ok) {
          const retryBuffer = await parseWorkersAiImage(retryResponse, model);
          if (retryBuffer) return retryBuffer;
        } else {
          const retryBody = await retryResponse.text().catch(() => '');
          console.warn(
            `[banner] cloudflare error ${retryResponse.status} (${model}): ${retryBody.slice(0, 400)}`,
          );
        }
      }
      return null;
    }
    return await parseWorkersAiImage(response, model);
  } catch (error) {
    console.warn(
      `[banner] fallo de red/timeout con ${model}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

/**
 * Genera la ilustración con Cloudflare Workers AI — EXCLUSIVAMENTE modelos de
 * Cloudflare (los modelos de imagen de Gemini no se usan en crónicas/roasts):
 *
 * 1. Modelo principal `config.model` (`@cf/black-forest-labs/flux-2-dev` por
 *    defecto, override `CLOUDFLARE_IMAGE_MODEL`) con `{ prompt, steps: 4 }`.
 * 2. Si falla o devuelve una respuesta inválida (buffer no validado), fallback
 *    automático `@cf/leonardo/phoenix-1.0` con
 *    `{ prompt, negative_prompt: PHOENIX_NEGATIVE_PROMPT }`.
 * 3. Si AMBOS modelos fallan, loguea el error (`[banner] ambos modelos …`) y
 *    devuelve null: el llamador decide el siguiente paso (Data Dragon en LoL /
 *    NO abrir hilo en crónicas de VALORANT) sin dejar nunca un cuadro vacío.
 *
 * Acepta respuesta binaria (`content-type: image/*`) y JSON
 * (`{ result: { image: "<base64>" } }`), siempre validada. Nunca lanza.
 */
export async function generateWithCloudflare(
  config: CloudflareImageConfig,
  prompt: string,
  /** Metadatos de auditoría del log estructurado (campeón + origen del prompt). */
  meta: { champion?: string; source?: string } = {},
): Promise<Buffer | null> {
  const finalPrompt = sanitizeImagePrompt(prompt);
  // Log estructurado ANTES de invocar Workers AI: modelo, campeón, origen del
  // prompt y prompt truncado/sanitizado (300 chars) para no saturar Render.
  logger.info('[banner] invocando Cloudflare Workers AI', {
    model: config.model,
    champion: meta.champion ?? null,
    source: meta.source ?? null,
    prompt: sanitizarPromptParaLog(finalPrompt),
  });
  // Si el override de CLOUDFLARE_IMAGE_MODEL ya apunta a phoenix, se le envía
  // `negative_prompt` desde el intento principal (nunca se le llama sin él).
  const esPhoenix = config.model === CF_FALLBACK_IMAGE_MODEL;

  // 1) Modelo principal (flux-2-dev u override; phoenix conserva su negative_prompt).
  const principal = await intentarModeloCloudflare(
    config,
    config.model,
    finalPrompt,
    esPhoenix ? { negative_prompt: PHOENIX_NEGATIVE_PROMPT } : { steps: 4 },
  );
  if (principal) return principal;

  // 2) Fallback automático: leonardo phoenix-1.0 con negative_prompt anti-texto.
  if (!esPhoenix) {
    console.info(
      `[banner] el modelo principal (${config.model}) falló; probando el fallback ${CF_FALLBACK_IMAGE_MODEL}`,
    );
    const fallback = await intentarModeloCloudflare(
      config,
      CF_FALLBACK_IMAGE_MODEL,
      finalPrompt,
      { negative_prompt: PHOENIX_NEGATIVE_PROMPT },
    );
    if (fallback) {
      console.info(`[banner] el fallback ${CF_FALLBACK_IMAGE_MODEL} generó la imagen`);
      return fallback;
    }
  }

  // 3) Guardrail: ambos modelos fallaron. Se loguea el error y se devuelve
  //    null para que NUNCA se publique una portada vacía en los foros.
  console.error(
    `[banner] ambos modelos de Cloudflare Workers AI fallaron (${config.model} y ${CF_FALLBACK_IMAGE_MODEL}); no hay imagen de crónica`,
  );
  return null;
}

/**
 * Resuelve la `key` del splash de Data Dragon: primero por `championId`
 * (catálogo local, cubre nombres localizados como "Nunu y Willump"), después
 * por nombre/alias y, como último recurso, por normalización simple.
 */
async function resolveSplashKey(request: RoastImageRequest): Promise<string> {
  if (request.championId !== null) {
    try {
      const catalog = await request.ddragon.getChampionCatalog();
      const champion = catalog.byKey.get(request.championId);
      if (champion) return champion.id;
    } catch (error) {
      logger.debug('[roast] catálogo Data Dragon no disponible para el splash', { error });
    }
  }
  try {
    const found = await request.ddragon.findChampion(request.championName);
    if (found) return found.id;
  } catch (error) {
    logger.debug('[roast] búsqueda de campeón falló; se normaliza el nombre', { error });
  }
  return normalizeChampionSplashKey(request.championName);
}

/**
 * Obtiene la imagen del roast siguiendo el orden garantizado
 * caché → Cloudflare Workers AI + Cloudinary → Data Dragon. Nunca lanza: el
 * fallback final siempre devuelve una URL del campeón.
 */
export async function getRoastImage(request: RoastImageRequest): Promise<RoastImageResult> {
  const bannerHash = roastBannerHash(request.championName, request.triggerType);

  // 1) Caché Neon (`event_banners`): URL de Cloudinary ya generada.
  if (request.cache) {
    try {
      const cached = await request.cache.getEventBannerByHash(bannerHash);
      if (cached) {
        console.info(`[banner] cache hit: ${bannerHash} → ${cached.secureUrl}`);
        return { imageUrl: cached.secureUrl, source: 'cache' };
      }
    } catch (error) {
      logger.debug('[roast] fallo leyendo la caché de imágenes (se continúa)', { error });
    }
  }

  // 2) Cloudflare Workers AI → Cloudinary (`ligoleyen/roasts`) → caché Neon.
  const cfConfig = readCloudflareImageConfig();
  if (cfConfig) {
    // Prioridad: `imagePrompt` enriquecido por Gemini (apariencia real del
    // campeón con descripción oficial de Data Dragon, ambientación por
    // trigger); sin él se usa el prompt local de respaldo.
    const imagePrompt =
      request.imagePrompt?.trim() ||
      buildRoastImagePrompt(request.championName, request.win, request.contextHint);
    // Log estructurado del prompt generado (origen `gemini` cuando la dirección
    // de arte vino de Gemini y `builder_local` cuando la compuso el builder
    // modular): modelo, campeón, fuente y prompt truncado a 300 chars.
    const fuentePrompt = request.imagePrompt?.trim() ? 'gemini' : 'builder_local';
    logger.info('[cronica] prompt generado para Cloudflare Workers AI', {
      model: cfConfig.model,
      champion: request.championName,
      source: fuentePrompt,
      prompt: sanitizarPromptParaLog(imagePrompt),
    });
    const buffer = await generateWithCloudflare(
      cfConfig,
      imagePrompt,
      { champion: request.championName, source: fuentePrompt },
    );
    if (buffer) {
      const uploaded = await uploadEventBanner(
        buffer,
        `roast-${request.championName}-${request.triggerType}`,
        ROAST_IMAGE_FOLDER,
      );
      if (uploaded.ok) {
        console.info(`[banner] subido a Cloudinary: ${uploaded.result.secureUrl}`);
        if (request.cache) {
          try {
            await request.cache.saveEventBanner({
              bannerHash,
              secureUrl: uploaded.result.secureUrl,
              publicId: uploaded.result.publicId,
            });
          } catch (error) {
            logger.debug('[roast] fallo cacheando la URL en Neon (se continúa)', { error });
          }
        }
        return { imageUrl: uploaded.result.secureUrl, source: 'cloudflare' };
      }
      console.warn(`[banner] subida a cloudinary falló: ${uploaded.message}`);
    } else {
      // Guardrail visible: modelo principal + fallback de Cloudflare fallaron.
      // El error ya lo registró `generateWithCloudflare`; aquí se marca el
      // salto al fallback de Data Dragon (la portada NUNCA queda vacía).
      console.warn(
        '[banner] Cloudflare Workers AI no produjo imagen (modelo principal + fallback fallaron); fallback a Data Dragon',
      );
    }
  } else {
    console.info(
      '[banner] cloudflare no configurado (define CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN); se usa Data Dragon',
    );
  }

  // 3) Fallback garantizado: splash art oficial de Riot Data Dragon.
  const splashKey = await resolveSplashKey(request);
  const imageUrl = dataDragonSplashUrl(splashKey);
  console.info(`[banner] fallback a Data Dragon: ${imageUrl}`);
  return { imageUrl, source: 'datadragon' };
}
