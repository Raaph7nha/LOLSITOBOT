import { logger } from '../utils/logger.js';
import { ROAST_IMAGE_FOLDER, uploadEventBanner } from './cloudinaryService.js';
import type { EventBannerCacheStore } from './cloudinaryService.js';
import type { DdragonService } from './ddragonService.js';

/**
 * Imagen temática del campeón para cada comentario sarcástico de
 * #chat-ligoleyen, reutilizando el pipeline de banners (caché `event_banners`
 * en Neon + subida a Cloudinary) con este orden de prioridad:
 *
 * 1. Caché Neon (`event_banners`) con `banner_hash = 'roast:' +
 *    championName.toLowerCase() + ':' + triggerType`: si existe, se devuelve su
 *    `secure_url` de Cloudinary al instante (`[banner] cache hit`).
 * 2. Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell` por defecto,
 *    override `CLOUDFLARE_IMAGE_MODEL`): POST a
 *    `https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/{model}`
 *    con `Authorization: Bearer {token}` y body `{ prompt, num_steps: 4 }`.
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
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) return null;
  return {
    accountId,
    apiToken,
    model: process.env.CLOUDFLARE_IMAGE_MODEL?.trim() || DEFAULT_CF_IMAGE_MODEL,
  };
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
 * Prompt de la ilustración épica/dramática del campeón acorde al contexto:
 * victoria (MVP/carry) o derrota/SoloQ (tilt/madrugada). Sin texto incrustado.
 */
export function buildRoastImagePrompt(
  championName: string,
  win: boolean,
  contextHint?: string | null,
): string {
  const mood = win
    ? 'triumphant victory pose, glowing trophy of dominion, golden hour rim light, the enemy team defeated in the background'
    : 'dramatic defeat scene, rain and dark storm clouds, lone heroic stance refusing to fall, embers and mist';
  const hint = contextHint?.trim() ? ` Context: ${contextHint.trim().slice(0, 200)}.` : '';
  return (
    `Epic dramatic high-detail digital painting of the League of Legends champion "${championName}" — ${mood}. ` +
    `Summoner's Rift scenery, cinematic lighting, League of Legends key-art vibe.${hint} ` +
    'STRICT RULE: absolutely no text, no letters, no words, no numbers, no logos, no watermarks and no UI elements; pure artwork only.'
  );
}

/**
 * Genera la ilustración con Cloudflare Workers AI. Acepta respuesta binaria
 * (`content-type: image/*`) y JSON (`{ result: { image: "<base64>" } }`).
 * Devuelve el Buffer o null (404/402/429/límite diario, respuesta sin imagen o
 * error de red): nunca lanza.
 */
export async function generateWithCloudflare(
  config: CloudflareImageConfig,
  prompt: string,
): Promise<Buffer | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/ai/run/${config.model}`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt, num_steps: 4 }),
      signal: AbortSignal.timeout(CF_TIMEOUT_MS),
    });
    if (!response.ok) {
      // 402/429 suelen ser límite de uso/créditos agotados: fallback directo.
      console.warn(`[roast] cloudflare workers ai rechazó la generación: HTTP ${response.status}`);
      return null;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.startsWith('image/')) {
      return Buffer.from(await response.arrayBuffer());
    }

    const data = (await response.json().catch(() => null)) as
      | { result?: { image?: string }; errors?: unknown }
      | null;
    const base64 = data?.result?.image;
    if (typeof base64 === 'string' && base64.length > 0) {
      return Buffer.from(base64, 'base64');
    }
    console.warn('[roast] cloudflare workers ai respondió sin imagen utilizable');
    return null;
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
    console.info(`[banner] generating with Cloudflare Workers AI (${cfConfig.model})`);
    const buffer = await generateWithCloudflare(
      cfConfig,
      buildRoastImagePrompt(request.championName, request.win, request.contextHint),
    );
    if (buffer) {
      const uploaded = await uploadEventBanner(
        buffer,
        `roast-${request.championName}-${request.triggerType}`,
        ROAST_IMAGE_FOLDER,
      );
      if (uploaded.ok) {
        console.info(`[banner] uploaded to Cloudinary: ${uploaded.result.secureUrl}`);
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
      console.warn(`[banner] cloudinary upload failed: ${uploaded.message}`);
    }
  } else {
    console.info(
      '[banner] cloudflare not configured (set CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN); using Data Dragon',
    );
  }

  // 3) Fallback garantizado: splash art oficial de Riot Data Dragon.
  const splashKey = await resolveSplashKey(request);
  const imageUrl = dataDragonSplashUrl(splashKey);
  console.info(`[banner] fallback to Data Dragon: ${imageUrl}`);
  return { imageUrl, source: 'datadragon' };
}