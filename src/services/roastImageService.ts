import { logger } from '../utils/logger.js';
import { ROAST_IMAGE_FOLDER, uploadEventBanner } from './cloudinaryService.js';
import type { EventBannerCacheStore } from './cloudinaryService.js';
import type { DdragonService } from './ddragonService.js';

/**
 * Imagen temática del campeón para cada comentario sarcástico del canal de
 * reportes LOLSITO, reutilizando el pipeline de banners (caché `event_banners`
 * en Neon + subida a Cloudinary) con este orden de prioridad:
 *
 * 1. Caché Neon (`event_banners`) con `banner_hash = 'roast:' +
 *    championName.toLowerCase() + ':' + triggerType`: si existe, se devuelve su
 *    `secure_url` de Cloudinary al instante (`[banner] cache hit`).
 * 2. Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell` por defecto,
 *    override `CLOUDFLARE_IMAGE_MODEL`): POST a
 *    `https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/{model}`
 *    con `Authorization: Bearer {token}` y body minimalista `{ prompt, steps: 4 }`
 *    (`num_steps` NO es compatible con Flux Schnell; si `steps: 4` devuelve 400,
 *    se reintenta una única vez con solo `{ prompt }`).
 *    Se aceptan respuestas binarias (`image/png`/`image/jpeg` →
 *    `arrayBuffer()` → Buffer) y JSON (`{ result: { image: "<base64>" } }`).
 *    El buffer se sube a Cloudinary (carpeta `ligoleyen/roasts`) y en Neon solo
 *    se guardan `secure_url` y `public_id` (nunca base64/BYTEA).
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

/** Modelo por defecto de Cloudflare Workers AI (override: `CLOUDFLARE_IMAGE_MODEL`). */
const DEFAULT_CF_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';

/** Presupuesto de tiempo de la generación en Cloudflare Workers AI (ms). */
const CF_TIMEOUT_MS = 25_000;

/** Tamaño mínimo aceptable de una imagen generada (evita cuadros vacíos o buffers corruptos). */
const MIN_IMAGE_BYTES = 1024;

/** Longitud máxima del prompt enviado a Workers AI (caracteres limpios). */
const CF_PROMPT_MAX_LEN = 500;

/** Prompt de respaldo cuando el sanitizado queda vacío (Flux nunca recibe prompt vacío). */
const FALLBACK_CF_PROMPT =
  'Epic cinematic dark fantasy digital painting of a League of Legends champion, dramatic lighting, Summoner\'s Rift scenery, key art quality';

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
   * `imagePrompt` en inglés generado por Gemini (`generateRoastContent`): si
   * viene, es el prompt enviado a Cloudflare Workers AI (tiene prioridad sobre
   * el prompt local `buildRoastImagePrompt`); null/undefined = prompt local.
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
 * PERSONAJE REAL: el campeón de LoL jugado con su vestimenta canónica,
 * silueta, arma/magia firme y paleta de color propia, con la pose/atmósfera
 * según el contexto (victoria/MVP-carry o derrota/SoloQ-tilt) y el ambiente
 * de la Grieta del Invocador de la región del campeón.
 *
 * REGLA ANTI-TEXTO AL FRENTE: el prompt INICIA con la prohibición estricta
 * de texto para sobrevivir a la truncación. La prohibición incluye:
 * - Texto, letras, palabras, números, logos, marcas, watermarks
 * - HUD, marcadores, UI, scoreboards
 * - Artefactos de texto inventado tipo `VALMANT`, `MigAnt`, `SUMMAIT`
 * - Cualquier letra o marca deformada por IA
 *
 * Los datos exactos de la partida (K/D/A, racha, etc.) viajan en el embed
 * de la tarjeta, NO en la imagen.
 */
export function buildRoastImagePrompt(
  championName: string,
  win: boolean,
  contextHint?: string | null,
): string {
  const mood = win
    ? 'triumphant victorious pose, golden rim light, trophy glow'
    : 'battered unbroken stance, rain and embers, dramatic low-key light';
  const hint = contextHint?.trim() ? ` Context: ${contextHint.trim().slice(0, 100)}.` : '';
  return (
    'STRICT RULE: pure character artwork only — absolutely no text, no letters, no words, no numbers, no logos, no brand names, no watermarks, no HUD, no scoreboards, no UI, no garbled or fake AI lettering, no invented text artifacts like VALMANT, MigAnt, SUMMAIT. ' +
    `League of Legends champion "${championName}" full-body key art: canonical outfit and silhouette, signature weapon or magic, personal color palette, ${mood}. ` +
    `Summoner's Rift atmosphere of the champion's region, painterly cinematic lighting.${hint}`
  );
}

/** Extrae la imagen de una respuesta exitosa de Workers AI (binaria o JSON base64). */
async function parseWorkersAiImage(response: Response): Promise<Buffer | null> {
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

  // Validación de buffer: tamaño mínimo y bytes mágicos PNG/JPEG
  if (!buffer || buffer.length < MIN_IMAGE_BYTES) {
    console.warn('[roast] cloudflare workers ai respondió sin imagen utilizable (buffer vacío o muy pequeño)');
    return null;
  }

  const esPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const esJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

  if (!esPng && !esJpeg) {
    console.warn('[roast] cloudflare workers ai respondió con formato no válido (no PNG/JPEG)');
    return null;
  }

  return buffer;
}

/**
 * Genera la ilustración con Cloudflare Workers AI. Envía el body minimalista
 * `{ prompt, steps: 4 }` compatible con Flux Schnell (sin `num_steps` ni campos
 * no soportados); si devuelve 400, reintenta una única vez con solo
 * `{ prompt }`. Antes del fallback loguea el detalle exacto del error
 * (`[banner] cloudflare error {status}: {body}` con los primeros 400 chars).
 * Acepta respuesta binaria (`content-type: image/*`) y JSON
 * (`{ result: { image: "<base64>" } }`). Devuelve el Buffer o null
 * (400/404/402/429/límite diario, respuesta sin imagen o error de red): nunca
 * lanza.
 */
export async function generateWithCloudflare(
  config: CloudflareImageConfig,
  prompt: string,
): Promise<Buffer | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/ai/run/${config.model}`;
  const finalPrompt = sanitizeImagePrompt(prompt);
  const headers = {
    Authorization: `Bearer ${config.apiToken}`,
    'Content-Type': 'application/json',
  };
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: finalPrompt, steps: 4 }),
      signal: AbortSignal.timeout(CF_TIMEOUT_MS),
    });
    if (!response.ok) {
      // Log del detalle exacto antes del fallback (402/429 = créditos/cuota agotada).
      const errBody = await response.text().catch(() => '');
      console.warn(`[banner] cloudflare error ${response.status}: ${errBody.slice(0, 400)}`);
      // 400 con `steps: 4`: el modelo puede rechazar ese campo → un único reintento
      // con el body mínimo `{ prompt }` (Flux Schnell acepta prompt suelto).
      if (response.status === 400) {
        const retryResponse = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ prompt: finalPrompt }),
          signal: AbortSignal.timeout(CF_TIMEOUT_MS),
        });
        if (retryResponse.ok) {
          const retryBuffer = await parseWorkersAiImage(retryResponse);
          if (retryBuffer) return retryBuffer;
        } else {
          const retryBody = await retryResponse.text().catch(() => '');
          console.warn(
            `[banner] cloudflare error ${retryResponse.status}: ${retryBody.slice(0, 400)}`,
          );
        }
      }
      return null;
    }
    return await parseWorkersAiImage(response);
  } catch (error) {
    console.warn(
      `[roast] fallo de red/timeout con Cloudflare Workers AI: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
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
    // campeón, arma icónica, región de Runaterra y ambientación por trigger);
    // sin él se usa el prompt local clásico.
    const imagePrompt =
      request.imagePrompt?.trim() ||
      buildRoastImagePrompt(request.championName, request.win, request.contextHint);
    // Diagnóstico visible en Render: cómo se describe a cada campeón.
    console.info(`[roast] imagePrompt: ${imagePrompt.slice(0, 500)}`);
    console.info(`[banner] generando con Cloudflare Workers AI (${cfConfig.model})`);
    const buffer = await generateWithCloudflare(
      cfConfig,
      imagePrompt,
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
