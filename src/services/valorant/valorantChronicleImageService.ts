import type { AppConfig } from '../../config/env.js';
import { truncate } from '../../utils/format.js';
import { logger } from '../../utils/logger.js';
import { uploadEventBanner } from '../cloudinaryService.js';
import {
  esBufferImagenValida,
  generateWithCloudflare,
  readCloudflareImageConfig,
} from '../roastImageService.js';
import {
  generateValorantChronicleImagePrompt,
  ANTI_TEXT_RULE,
  IMAGE_PROMPT_CLOSING,
} from '../geminiService.js';
import { getValorantAgentOfficialDescription } from './valorantAgentCatalog.js';

/**
 * Renderizador de la IMAGEN de crónica de VALORANT — SEPARADO del de League
 * of Legends (`roastImageService`, carpeta `ligoleyen/roasts`).
 *
 * Pipeline de dirección de arte (misma filosofía que `cronicas-grieta`):
 *
 * 1. Gemini SOLO para TEXTO (`GEMINI_TEXT_MODEL`, default
 *    `gemini-3.5-flash-lite`): recibe el nombre del agente + su DESCRIPCIÓN
 *    OFICIAL de valorant-api.com (`valorantAgentCatalog`) y genera el
 *    `imagePrompt` en inglés de 35–55 palabras con la apariencia física
 *    EXACTA del personaje (rostro, peinado, atuendo, paleta de colores,
 *    habilidades/energía), pose dinámica e iluminación cinematográfica según
 *    el resultado de la partida. NUNCA se usa un modelo de imagen de Gemini
 *    (`GEMINI_IMAGE_MODEL`) en este pipeline.
 * 2. Respaldo determinístico enriquecido (`buildValorantChroniclePrompt`) si
 *    Gemini no está configurado, falla o queda fuera de rango: misma dirección
 *    de arte construida en código con la descripción oficial.
 * 3. Cloudflare Workers AI renderiza la imagen — EXCLUSIVAMENTE modelos de
 *    Cloudflare: `@cf/black-forest-labs/flux-2-dev` (principal, override
 *    `CLOUDFLARE_IMAGE_MODEL`) y fallback automático `@cf/leonardo/phoenix-1.0`
 *    con `negative_prompt` anti-texto (cadena de `roastImageService`).
 * 4. El buffer se valida (`esBufferImagenValida`: tamaño mínimo + bytes
 *    mágicos PNG/JPEG) y se sube a Cloudinary (carpeta propia
 *    `ligoleyen/valorant`). Los datos exactos de la partida (Riot ID, agente,
 *    mapa, resultado y rondas, K/D/A, ACS, daño y etiqueta de destaque) viajan
 *    en el embed de la tarjeta del foro — la imagen es solo la portada.
 *
 * PROHIBICIÓN ABSOLUTA DE TEXTO EN LA IMAGEN: todo `imagePrompt` (Gemini o
 * respaldo) inicia con `ANTI_TEXT_RULE` y cierra con `IMAGE_PROMPT_CLOSING`, y
 * no nombra el juego, mapas ni títulos: cero artefactos de letras deformes
 * inventadas tipo `VALMANT`, `MigAnt`, `SUMMAIT` (la causa histórica eran
 * ganchos textuales como el nombre del juego/mapa dentro del prompt).
 *
 * Se usa ÚNICAMENTE en las publicaciones que califiquen como destacadas en
 * `#cronicas-valorant` (las partidas normales de `#reportes-valorant` no
 * generan imagen).
 *
 * GUARDRAIL DE PUBLICACIÓN SIN CUADROS VACÍOS: si Cloudflare no está
 * configurado, AMBOS modelos fallan, la imagen es inválida (bytes mágicos/
 * tamaño mínimo) o la subida a Cloudinary falla, devuelve `null` y el llamador
 * NO debe abrir el hilo del foro (el aviso normal queda en
 * `#reportes-valorant` sin menciones). Nunca lanza.
 */

/** Carpeta de Cloudinary para las imágenes de crónica de VALORANT. */
const VALORANT_CHRONICLE_FOLDER = 'ligoleyen/valorant';

/** Datos de la partida necesarios para la portada de la crónica. */
export interface ValorantChronicleImageData {
  /** Riot ID (`Nombre#TAG`) — diagnóstico y pista del public_id. */
  riotId: string;
  /** Agente jugado (nombre en inglés que devuelve HenrikDev). */
  agent: string;
  /** Mapa de la partida (nombre visible); SOLO viaja en el embed, nunca en la imagen. */
  map: string;
  /** Victoria o derrota: cambia la ambientación del arte. */
  won: boolean;
}

/**
 * Respaldo DETERMINÍSTICO ENRIQUECIDO del `imagePrompt` de la crónica: se usa
 * cuando Gemini no responde, falla o queda fuera de rango (35–55 palabras).
 *
 * CENTRADO EN EL PERSONAJE REAL: el agente jugado (p. ej. Clove) con su
 * descripción oficial de valorant-api.com, vestimenta canónica, silueta, arma
 * firma y paleta de color propia, la energía de su habilidad y la
 * pose/atmósfera según el resultado (victoria/derrota).
 *
 * REGLA ANTI-TEXTO AL FRENTE: el prompt INICIA con `ANTI_TEXT_RULE` para
 * sobrevivir a la truncación a 500 caracteres de `sanitizeImagePrompt` —
 * ponerla al final era la causa de los artefactos de texto inventado
 * (`VALMANT`, `MigAnt`, `SUMMAIT`…): el modelo generaba letras deformes
 * porque nunca recibía la prohibición. NO nombra el juego ni el mapa (son
 * ganchos textuales): los datos exactos de la partida viajan en el embed de
 * la tarjeta, no en la imagen.
 */
export function buildValorantChroniclePrompt(
  data: ValorantChronicleImageData,
  officialDescription?: string | null,
): string {
  const pose = data.won
    ? 'triumphant dynamic pose, radiant victorious energy rising, heroic cinematic lighting'
    : 'battle-worn determined stance, smoldering smoke and embers, dramatic low-key cinematic lighting';
  const descripcion = officialDescription?.trim()
    ? ` Official design: ${truncate(officialDescription.trim(), 200)}.`
    : '';
  return (
    `${ANTI_TEXT_RULE} ` +
    `Agent "${data.agent}" of a futuristic tactical shooter, canonical outfit and silhouette, personal color palette,${descripcion} ` +
    `signature ability energy glowing, ${pose}, generic futuristic tactical facility atmosphere in the background, ` +
    `cinematic high-detail digital painting, key art quality. ${IMAGE_PROMPT_CLOSING}`
  );
}

/**
 * Renderiza la imagen de crónica de VALORANT: descripción oficial del agente
 * (valorant-api.com) → dirección de arte con Gemini (texto) o respaldo
 * determinístico → generación con Cloudflare Workers AI (flux-2-dev principal,
 * phoenix-1.0 con `negative_prompt` como fallback) → validación del buffer →
 * subida a Cloudinary (`ligoleyen/valorant`).
 *
 * Devuelve la `secure_url` o `null` en cualquier fallo (Cloudflare no
 * configurado, AMBOS modelos fallaron, imagen inválida o subida fallida): el
 * llamador omite el hilo del foro y deja el aviso normal en
 * `#reportes-valorant` — NUNCA se abre un hilo con portada vacía. Nunca lanza.
 */
export async function renderValorantChronicleImage(
  data: ValorantChronicleImageData,
  config: AppConfig,
): Promise<string | null> {
  const cfConfig = readCloudflareImageConfig();
  if (!cfConfig) {
    logger.warn(
      '[valorant-cronica] Cloudflare Workers AI no configurado (CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN); no se genera imagen de crónica',
      { riotId: data.riotId },
    );
    return null;
  }

  // 1) Dirección de arte con Gemini (SOLO texto): nombre del agente +
  //    descripción oficial de valorant-api.com → `imagePrompt` en inglés de
  //    35–55 palabras. Sin Gemini (o fuera de rango) → respaldo determinístico
  //    enriquecido con la misma descripción oficial.
  const descripcionAgente = await getValorantAgentOfficialDescription(data.agent);
  const promptGemini = await generateValorantChronicleImagePrompt(config, {
    agent: data.agent,
    officialDescription: descripcionAgente,
    won: data.won,
  });
  const imagePrompt = promptGemini ?? buildValorantChroniclePrompt(data, descripcionAgente);
  logger.info('[valorant-cronica] Dirección de arte de la crónica', {
    riotId: data.riotId,
    agent: data.agent,
    fuente: promptGemini ? 'gemini' : 'fallback-deterministico',
    descripcionOficial: descripcionAgente !== null,
    prompt: imagePrompt.slice(0, 300),
  });

  // 2) Renderizado EXCLUSIVO con Cloudflare Workers AI: flux-2-dev principal
  //    (override CLOUDFLARE_IMAGE_MODEL) y fallback automático phoenix-1.0 con
  //    negative_prompt anti-texto. Si ambos fallan, `generateWithCloudflare`
  //    loguea el error y devuelve null.
  logger.info('[valorant-cronica] Generando imagen de crónica', {
    model: cfConfig.model,
    riotId: data.riotId,
    agent: data.agent,
    map: data.map,
  });
  const buffer = await generateWithCloudflare(cfConfig, imagePrompt);

  // 3) Guardrail de publicación: buffer inválido (o ambos modelos fallidos) →
  //    NO se abre hilo en `#cronicas-valorant` (el aviso normal queda en
  //    `#reportes-valorant` sin menciones).
  if (!esBufferImagenValida(buffer)) {
    logger.error(
      '[valorant-cronica] La generación de imagen falló o devolvió una imagen inválida (modelo principal + fallback de Cloudflare); NO se abrirá hilo en el foro',
      { riotId: data.riotId },
    );
    return null;
  }

  const uploaded = await uploadEventBanner(
    buffer,
    `cronica-valorant-${data.agent}-${data.map}`.toLowerCase(),
    VALORANT_CHRONICLE_FOLDER,
  );
  if (!uploaded.ok) {
    logger.error(
      '[valorant-cronica] La subida a Cloudinary falló; NO se abrirá hilo en el foro',
      { riotId: data.riotId, message: uploaded.message },
    );
    return null;
  }

  logger.info('[valorant-cronica] Imagen de crónica subida a Cloudinary', {
    riotId: data.riotId,
    secureUrl: uploaded.result.secureUrl,
  });
  return uploaded.result.secureUrl;
}