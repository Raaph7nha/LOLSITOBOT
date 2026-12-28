import { logger } from '../../utils/logger.js';
import { uploadEventBanner } from '../cloudinaryService.js';
import {
  generateWithCloudflare,
  readCloudflareImageConfig,
} from '../roastImageService.js';

/**
 * Renderizador de la IMAGEN de crónica de VALORANT — SEPARADO del de League
 * of Legends (`roastImageService`, carpeta `ligoleyen/roasts`).
 *
 * Mismo enfoque visual limpio que `cronicas-grieta`: artefacto IA con
 * identidad de VALORANT (Cloudflare Workers AI, Flux) SIN texto incrustado,
 * subido a Cloudinary en la carpeta propia `ligoleyen/valorant`. Los datos
 * exactos de la partida (Riot ID, agente, mapa, resultado y rondas, K/D/A,
 * ACS, daño y etiqueta de destaque MVP/racha) viajan en el embed de la
 * tarjeta del foro — igual que en `cronicas-grieta`, donde la imagen es la
 * portada y los datos viven en la tarjeta. El prompt describe agente, mapa y
 * ambientación de victoria/derrota para que la portada "muestre" la partida.
 *
 * Se usa ÚNICAMENTE en las publicaciones que califiquen como destacadas en
 * `#cronicas-valorant` (las partidas normales de `#reportes-valorant` no
 * generan imagen).
 *
 * RESILIENCIA SIN CUADROS VACÍOS: si Cloudflare no está configurado, la
 * generación falla, la imagen es inválida (bytes mágicos/tamaño mínimo) o la
 * subida a Cloudinary falla, devuelve `null` y el llamador NO debe abrir el
 * hilo del foro (el aviso normal queda en `#reportes-valorant` sin
 * menciones). Nunca lanza.
 */

/** Carpeta de Cloudinary para las imágenes de crónica de VALORANT. */
const VALORANT_CHRONICLE_FOLDER = 'ligoleyen/valorant';

/** Tamaño mínimo aceptable de una imagen generada (evita cuadros vacíos). */
const MIN_IMAGE_BYTES = 1024;

/** Datos de la partida necesarios para la portada de la crónica. */
export interface ValorantChronicleImageData {
  /** Riot ID (`Nombre#TAG`) — diagnóstico y pista del public_id. */
  riotId: string;
  /** Agente jugado (nombre en inglés que devuelve HenrikDev). */
  agent: string;
  /** Mapa de la partida (nombre visible). */
  map: string;
  /** Victoria o derrota: cambia la ambientación del arte. */
  won: boolean;
}

/**
 * Prompt de la portada (EN para el modelo externo, según `AGENTS.md`),
 * CENTRADO EN EL PERSONAJE REAL: el agente de VALORANT jugado (p. ej. Clove)
 * con su vestimenta canónica, silueta, arma firme, paleta de color propia, la
 * pose/atmósfera según el resultado (victoria/derrota) y la ambientación del
 * mapa.
 *
 * REGLA ANTI-TEXTO AL FRENTE: el prompt INICIA con la prohibición estricta
 * de texto para sobrevivir a la truncación. La prohibición incluye:
 * - Texto, letras, palabras, números, logos, marcas, watermarks
 * - HUD, marcadores, UI, scoreboards
 * - Artefactos de texto inventado tipo `VALMANT`, `MigAnt`, `SUMMAIT`
 * - Cualquier letra o marca deformada por IA
 *
 * Los datos exactos de la partida (Riot ID, agente, mapa, rondas, K/D/A)
 * viajan en el embed de la tarjeta, NO en la imagen.
 */
export function buildValorantChroniclePrompt(data: ValorantChronicleImageData): string {
  const pose = data.won
    ? 'triumphant victorious pose, glowing crimson energy rising'
    : 'battle-worn gritty stance, smoldering smoke and embers';
  return (
    'STRICT RULE: pure character artwork only — absolutely no text, no letters, no words, no numbers, no logos, no brand names, no watermarks, no HUD, no scoreboards, no UI, no garbled or fake AI lettering, no invented text artifacts like VALMANT, MigAnt, SUMMAIT. ' +
    `VALORANT agent "${data.agent}" full-body key art: canonical outfit and silhouette, signature weapon, personal color palette, ${pose}. ` +
    `${data.map} map atmosphere in the background, dark navy and crimson accents, cinematic tactical FPS splash-art quality.`
  );
}

/**
 * Valida que el buffer generado sea una imagen real (bytes mágicos PNG/JPEG y
 * tamaño mínimo): evita subir "cuadros vacíos" o respuestas erróneas a
 * Cloudinary y abrir hilos en blanco en `#cronicas-valorant`.
 */
export function esBufferImagenValida(buffer: Buffer | null): buffer is Buffer {
  if (!buffer || buffer.length < MIN_IMAGE_BYTES) return false;
  const esPng =
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const esJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  return esPng || esJpeg;
}

/**
 * Renderiza la imagen de crónica de VALORANT: generación IA (Cloudflare
 * Workers AI) → validación → subida a Cloudinary (`ligoleyen/valorant`).
 * Devuelve la `secure_url` o `null` en cualquier fallo (Cloudflare no
 * configurado, generación inválida o subida fallida): el llamador omite el
 * hilo del foro y deja el aviso normal en `#reportes-valorant`. Nunca lanza.
 */
export async function renderValorantChronicleImage(
  data: ValorantChronicleImageData,
): Promise<string | null> {
  const cfConfig = readCloudflareImageConfig();
  if (!cfConfig) {
    logger.warn(
      '[valorant-cronica] Cloudflare Workers AI no configurado (CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN); no se genera imagen de crónica',
      { riotId: data.riotId },
    );
    return null;
  }

  const prompt = buildValorantChroniclePrompt(data);
  logger.info('[valorant-cronica] Generando imagen de crónica', {
    model: cfConfig.model,
    riotId: data.riotId,
    agent: data.agent,
    map: data.map,
  });

  const buffer = await generateWithCloudflare(cfConfig, prompt);
  if (!esBufferImagenValida(buffer)) {
    logger.error(
      '[valorant-cronica] La generación de imagen falló o devolvió una imagen inválida; NO se abrirá hilo en el foro',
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