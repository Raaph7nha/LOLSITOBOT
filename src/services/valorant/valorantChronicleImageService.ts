import { logger } from '../../utils/logger.js';
import { uploadEventBanner } from '../cloudinaryService.js';
import { getValorantAgentDisplayIcon } from './valorantAgentCatalog.js';

/**
 * Renderizador de la IMAGEN de crónica de VALORANT — SEPARADO del de League
 * of Legends (`roastImageService`, carpeta `ligoleyen/roasts`).
 *
 * Pipeline de arte oficial:
 *
 * 1. Usa el arte oficial de la API de Valorant (valorant-api.com):
 *    - `assets.agent.full` (URL https) del historial de HenrikDev para la
 *      portada de la tarjeta del foro.
 *    - Si HenrikDev no trae `assets.agent.full`, usa el `displayIcon` del
 *      catálogo oficial de agentes.
 *    - Si tampoco está disponible, devuelve null y el hilo del foro se omite.
 *
 * 2. Caché en memoria (Neon no persiste buffers de imagen) + subida a Cloudinary
 *    (carpeta `ligoleyen/valorant`).
 *
 * 3. El embed viaja con los datos de la partida (Riot ID, agente, mapa, resultado
 *    y rondas, K/D/A, ACS, daño y etiqueta de destaque) — la imagen es solo
 *    la portada visual.
 *
 * GUARDRAIL DE PUBLICACIÓN SIN CUADROS VACÍOS: si no hay arte oficial disponible,
 * devuelve `null` y el llamador NO debe abrir el hilo del foro (el aviso normal
 * queda en `#reportes-valorant` sin menciones). Nunca lanza.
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
  /**
   * Arte oficial del agente (URL https) — `assets.agent.full` de HenrikDev.
   * Si es null, se usará el displayIcon del catálogo oficial como fallback.
   */
  agentArtUrl?: string | null;
}

/**
 * Resuelve la URL del arte oficial del agente para la portada de la crónica:
 * 1. URL proporcionada directamente (de HenrikDev `assets.agent.full`)
 * 2. Fallback al displayIcon del catálogo oficial (valorant-api.com)
 *
 * Devuelve null si no hay arte disponible (el hilo del foro se omite).
 */
export async function obtenerArteCronicaAgente(
  agentName: string,
  agentArtUrl: string | null | undefined,
): Promise<string | null> {
  // 1) Prioridad: arte full de HenrikDev (assets.agent.full)
  if (typeof agentArtUrl === 'string' && agentArtUrl.startsWith('https://')) {
    return agentArtUrl;
  }

  // 2) Fallback: displayIcon del catálogo oficial de agentes
  const displayIcon = await getValorantAgentDisplayIcon(agentName);
  if (displayIcon) {
    logger.debug('[valorant-cronica] Usando displayIcon como fallback para el arte del agente', {
      agente: agentName,
    });
    return displayIcon;
  }

  return null;
}

/**
 * Renderiza la imagen de crónica de VALORANT usando arte oficial de la API:
 * - Prioridad 1: `assets.agent.full` de HenrikDev (URL https)
 * - Prioridad 2: `displayIcon` del catálogo oficial de agentes
 *
 * Devuelve la `secure_url` de Cloudinary o `null` si no hay arte disponible:
 * el llamador omite el hilo del foro y deja el aviso normal en `#reportes-valorant`.
 * Nunca lanza.
 */
export async function renderValorantChronicleImage(
  data: ValorantChronicleImageData,
): Promise<string | null> {
  // 1) Obtener arte oficial del agente
  const arteUrl = await obtenerArteCronicaAgente(data.agent, data.agentArtUrl);

  if (!arteUrl) {
    logger.warn(
      '[valorant-cronica] No se encontró arte oficial del agente; ' +
        'el hilo del foro se omite (aviso en #reportes-valorant)',
      { riotId: data.riotId, agente: data.agent },
    );
    return null;
  }

  // 2) Descargar el arte desde la URL
  let buffer: Buffer | null = null;
  try {
    const response = await fetch(arteUrl);
    if (!response.ok) {
      logger.warn(
        '[valorant-cronica] Falló la descarga del arte oficial; el hilo del foro se omite',
        { riotId: data.riotId, agente: data.agent, url: arteUrl, status: response.status },
      );
      return null;
    }
    const arrayBuffer = await response.arrayBuffer();
    buffer = Buffer.from(arrayBuffer);
  } catch (error) {
    logger.error(
      '[valorant-cronica] Error al descargar el arte oficial del agente',
      { riotId: data.riotId, agente: data.agent, error },
    );
    return null;
  }

  // 3) Validar el buffer (tamaño mínimo + bytes mágicos PNG/JPEG)
  const MIN_IMAGE_BYTES = 1024;
  const esPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const esJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

  if (!esPng && !esJpeg) {
    logger.error(
      '[valorant-cronica] El arte descargado no es una imagen válida (PNG/JPEG); el hilo del foro se omite',
      { riotId: data.riotId, agente: data.agent, tamanoBytes: buffer.length },
    );
    return null;
  }

  // 4) Subir a Cloudinary
  const uploaded = await uploadEventBanner(
    buffer,
    `cronica-valorant-${data.agent}-${data.map}-${data.riotId}`.toLowerCase(),
    VALORANT_CHRONICLE_FOLDER,
  );

  if (!uploaded.ok) {
    logger.error(
      '[valorant-cronica] La subida a Cloudinary falló; el hilo del foro se omite',
      { riotId: data.riotId, agente: data.agent, message: uploaded.message },
    );
    return null;
  }

  logger.info('[valorant-cronica] Imagen de crónica subida a Cloudinary', {
    riotId: data.riotId,
    agente: data.agent,
    secureUrl: uploaded.result.secureUrl,
  });

  return uploaded.result.secureUrl;
}