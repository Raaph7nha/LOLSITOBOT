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

/**
 * Modelo de respaldo para el texto de los roast: si `GEMINI_TEXT_MODEL`
 * devuelve 404 (modelo inexistente en el despliegue), se intenta UNA vez con
 * este antes de caer al fallback local aleatorio del roastService.
 */
const GEMINI_ROAST_FALLBACK_MODEL = 'gemini-3-flash-preview';

/** Límite duro del comentario sarcástico (< 240 caracteres). */
const MAX_ROAST_LENGTH = 239;

export interface GeneratedBanner {
  /** Imagen en base64 (sin prefijo `data:`). */
  base64: string;
  mimeType: string;
}

export interface EventCopyRequest {
  /** Título del evento. */
  title: string;
  /** Qué se anuncia (p. ej. "Clash", "evento personalizado"). */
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
function logGeminiFailure(kind: 'banner' | 'copy' | 'roast' | 'squad', model: string, error: unknown): void {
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
 * (`[banner] gemini falló: <status/message>`) sin parsear mensajes.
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

// ── Comentarios sarcásticos del canal de reportes (roastService) ────────────

export interface RoastTextRequest {
  /** Discord id del jugador (se menciona como `<@discordId>` en el texto). */
  discordId: string;
  /** Campeón de la partida que disparó el roast. */
  championName: string;
  /** Trigger real detectado (`carry_mvp`, `lose_streak`, …). */
  triggerType: string;
  /** Datos reales de la partida/racha para el prompt (KDA, derrotas, etc.). */
  facts: string;
}

/** Resultado estructurado de la llamada única de roast: texto + prompt de imagen. */
export interface RoastContent {
  /** Comentario sarcástico en español (< 240 chars); null si Gemini no pudo generarlo. */
  roast: string | null;
  /**
   * Descripción visual en inglés (250–420 chars) para
   * `@cf/black-forest-labs/flux-1-schnell`; incluye el respaldo fiel al
   * campeón si el JSON de Gemini falla al parsearse.
   */
  imagePrompt: string | null;
}

/**
 * Prompt del roast estructurado: UNA sola llamada a `GEMINI_TEXT_MODEL`
 * (default `gemini-3.5-flash-lite`) que devuelve un JSON con `roast`
 * (español, < 240 chars, humor sarcáístico/bully amistoso con mención
 * `<@discordId>`, estadísticas reales y guiños al kit/lore del campeón) e
 * `imagePrompt` (inglés, 250–420 chars, apariencia física/vestimenta/arma
 * icónica/región de Runaterra del campeón real, ambientado según el trigger).
 *
 * IMPORTANTE: el `imagePrompt` generado se envía a Cloudflare Workers AI
 * (`@cf/black-forest-labs/flux-1-schnell`) y debe contener al inicio la
 * prohibición de texto para evitar artefactos IA como `VALMANT`, `MigAnt`, `SUMMAIT`.
 */
export function buildRoastStructuredPrompt(request: RoastTextRequest): string {
  return [
    'Eres el humorista sarcástico del servidor de Discord de League of Legends "LIGOLEYEN".',
    'Responde UN solo objeto JSON valido (sin markdown y sin texto fuera del JSON) con exactamente dos campos de texto: "roast" e "imagePrompt".',
    `Jugador: <@${request.discordId}>. Campeon: ${request.championName}. Situacion real detectada (${request.triggerType}): ${truncate(request.facts.trim(), 300)}.`,
    'Campo "roast" (espanol): 1-2 frases CORTAS (maximo 239 caracteres) con humor sarcástico y bully amistoso para burlarte cariniosamente de un amigo gamer; empieza mencionando al jugador con su mención <@...>; di su campeon REAL de League of Legends y usa sus estadisticas reales (KDA, racha, muertes, dano o modo) cuando aparezcan en los datos; inclui un guino al kit o al lore del campeon (por ejemplo: trampas y headshots de Caitlyn, lanzas de Kalista, rayos de Volibear, escudo de Braum, niebla de Fiddlesticks); PROHIBIDO groserias pesadas, insultos reales, apodos crueles o toxicidad real (es humor entre amigos que se quieren); sin markdown, sin emojis al inicio y sin mencionar que fue generado por IA.',
    'Campo "imagePrompt" (ingles, 250-420 caracteres): descripcion visual precisa para el generador @cf/black-forest-labs/flux-1-schnell; describe la apariencia fisica REAL del campeon de League of Legends (piel, cabello, vestimenta, armadura), su arma o herramienta iconica y su region de Runaterra; ambienta la escena segun la situacion detectada: carry_mvp = pose heroica, epica y triunfante con efectos de poder y estilo splash art de fantasia; lose_streak o rough_game = tono comico-dramatico con el campeon derrotado y exhausto, rodeado de humo, escombros o resplandor rojo de derrota, expresivo y humoristico; solo_grind = el campeon solitario en Summoner\'s Rift o en una taberna de Runaterra mirando el horizonte esperando companeros; late_night = iluminacion nocturna de madrugada con luna y ambiente cansado en la Grieta; cualquier otro caso = usa la situacion de los datos con el mismo estilo cinemático; CRUCIAL: INICIA el prompt con: "STRICT RULE: pure character artwork only — absolutely no text, no letters, no words, no numbers, no logos, no brand names, no watermarks, no HUD, no scoreboards, no UI, no garbled or fake AI lettering, no invented text artifacts like VALMANT, MigAnt, SUMMAIT;" y cierra con: pure artwork only.',
  ].join(' ');
}

/** Limpia el texto del roast: sin comillas, con la mención y < 240 caracteres. */
function sanitizeRoastText(text: string, discordId: string): string | null {
  let clean = text
    .replace(/^["'«»“”]+|["'«»“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (!clean.includes(`<@${discordId}>`)) {
    clean = `<@${discordId}>, ${clean}`;
  }
  return truncate(clean, MAX_ROAST_LENGTH);
}

/** Payload JSON esperado de la respuesta estructurada del roast. */
interface RoastJsonPayload {
  roast?: unknown;
  imagePrompt?: unknown;
}

/**
 * Extrae el objeto JSON de la respuesta de Gemini tolerando cercas de código
 * (```json … ```) y texto residuo alrededor: busca la primera `{` hasta la
 * última `}` e intenta parsear; null si no hay JSON utilizable.
 */
function parseRoastJsonPayload(raw: string): RoastJsonPayload | null {
  const cleaned = raw.replace(/```[a-zA-Z]*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as RoastJsonPayload;
  } catch {
    return null;
  }
}

/**
 * `imagePrompt` de respaldo cuando el JSON de Gemini falla al parsearse (o el
 * campo viene vacío/corto): exige explícitamente el diseño de personaje real
 * del campeón de League of Legends en estilo splash art de Runaterra.
 */
export function buildFallbackImagePrompt(championName: string): string {
  return (
    `League of Legends champion ${championName}, authentic Runeterra character design, fantasy splash art style, ` +
    'accurate physical appearance, clothing and iconic weapon, Summoner\'s Rift scenery, cinematic dramatic lighting, ' +
    'epic high-detail digital painting, League of Legends key-art vibe. ' +
    'Absolutely no text, no letters, no words, no numbers, no logos, no watermarks and no UI elements; pure artwork only.'
  );
}

/**
 * Resuelve el `imagePrompt` final: si el campo de Gemini llega con contenido
 * razonable (>= 60 caracteres) se usa (recortado a 420); si falta, viene vacío
 * o el JSON falló, se devuelve el respaldo fiel al campeón.
 */
function resolveRoastImagePrompt(rawImagePrompt: unknown, championName: string): string {
  const cleaned =
    typeof rawImagePrompt === 'string' ? rawImagePrompt.replace(/\s+/g, ' ').trim() : '';
  if (cleaned.length >= 60) return cleaned.slice(0, 420);
  return buildFallbackImagePrompt(championName);
}

/**
 * Genera en UNA sola llamada el comentario sarcástico (`roast`) y el prompt de
 * imagen (`imagePrompt`) con `GEMINI_TEXT_MODEL` (default
 * `gemini-3.5-flash-lite`), pidiendo respuesta JSON estructurada
 * (`responseMimeType` + `responseSchema`; si el modelo la rechaza con 400 se
 * reintenta solo con `responseMimeType`). Si el JSON falla al parsearse, el
 * texto limpio se usa como `roast` y el `imagePrompt` pasa al respaldo que
 * incluye explícitamente `"League of Legends champion ${championName},
 * authentic Runeterra character design, fantasy splash art style"`. Si el
 * modelo configurado devuelve 404, intenta UNA vez con `gemini-3-flash-preview`;
 * ante cualquier otro fallo loguea WARN y devuelve null (el roastService usa su
 * fallback local aleatorio). Nunca usa endpoints de imagen de Gemini. Nunca
 * lanza.
 */
export async function generateRoastContent(
  config: AppConfig,
  request: RoastTextRequest,
): Promise<RoastContent | null> {
  if (!isGeminiEnabled(config)) return null;

  const prompt = buildRoastStructuredPrompt(request);
  const models =
    config.geminiTextModel === GEMINI_ROAST_FALLBACK_MODEL
      ? [config.geminiTextModel]
      : [config.geminiTextModel, GEMINI_ROAST_FALLBACK_MODEL];

  for (let index = 0; index < models.length; index += 1) {
    const model = models[index] as string;
    try {
      let data: GeminiGenerateContentResponse;
      try {
        data = await callGenerateContent(config, model, {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.9,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'object',
              properties: {
                roast: { type: 'string' },
                imagePrompt: { type: 'string' },
              },
              required: ['roast', 'imagePrompt'],
            },
          },
        });
      } catch (error) {
        // Despliegues que rechazan `responseSchema` (400): reintenta una vez
        // con JSON forzado solo por `responseMimeType` (el prompt ya exige el
        // objeto JSON con los dos campos).
        if (error instanceof GeminiApiError && error.status === 400) {
          data = await callGenerateContent(config, model, {
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9, responseMimeType: 'application/json' },
          });
        } else {
          throw error;
        }
      }

      const raw = extractText(data);
      if (!raw) {
        logger.warn('Google AI Studio devolvió texto vacío para el roast', {
          model,
          blockReason: data.promptFeedback?.blockReason ?? null,
        });
        return null;
      }

      const parsed = parseRoastJsonPayload(raw);
      // JSON válido: cada campo va a su sitio. JSON roto (parsed === null): el
      // texto limpio se intenta como `roast` y `imagePrompt` usa el respaldo.
      const roast = sanitizeRoastText(
        typeof parsed?.roast === 'string' ? parsed.roast : parsed ? '' : raw,
        request.discordId,
      );
      const imagePrompt = resolveRoastImagePrompt(parsed?.imagePrompt, request.championName);
      if (!roast) return { roast: null, imagePrompt };
      return { roast, imagePrompt };
    } catch (error) {
      const isNotFound = error instanceof GeminiApiError && error.status === 404;
      if (isNotFound && index < models.length - 1) {
        logger.info(
          `[roast] ${model} devolvió 404; reintentando una vez con ${models[index + 1]}`,
          { model, fallback: models[index + 1] },
        );
        continue;
      }
      logGeminiFailure('roast', model, error);
      return null;
    }
  }
  return null;
}

/**
 * Wrapper retrocompatible: devuelve solo el comentario sarcástico
 * (`RoastContent.roast`) de la llamada estructurada `roast` + `imagePrompt`
 * de `generateRoastContent`.
 */
export async function generateRoastText(
  config: AppConfig,
  request: RoastTextRequest,
): Promise<string | null> {
  const content = await generateRoastContent(config, request);
  return content?.roast ?? null;
}

// ── Póster de escuadra de /buscar-equipo (party_lobbies) ────────────────────

/** Datos reales de un integrante de la sala para el prompt del póster. */
export interface SquadMemberFacts {
  /** Riot ID (`Nombre#TAG`) o `sin vincular` si no tiene cuenta ligada. */
  riotId: string;
  /** Rol que ocupa en la sala (Top, Jg, Mid, Adc, Supp, Fill). */
  roleLabel: string;
  /** Elo actual (p. ej. `Oro II · 45 LP`) o `sin elo`. */
  rankText: string;
  /** Campeones principales (máx. 3); vacío si no se pudieron resolver. */
  champions: string[];
}

export interface SquadContentRequest {
  /** Modalidad de la sala (p. ej. `Flex (5v5)`). */
  mode: string;
  /** Nota opcional del creador (máx. 100 caracteres). */
  note: string | null;
  /** Integrantes de la escuadra completa. */
  members: SquadMemberFacts[];
}

/** Resultado de la llamada única: copy épico + prompt de imagen. */
export interface SquadContent {
  /** Frase épica/divertida en español (< 220 caracteres); null si falló. */
  hypeCopy: string | null;
  /** Descripción visual en inglés (300–450 caracteres); null si falló. */
  imagePrompt: string | null;
}

/** Límite duro del hype copy (< 220 caracteres exigidos por la sala). */
const MAX_HYPE_LENGTH = 219;

/** Payload JSON esperado de la respuesta estructurada del póster. */
interface SquadJsonPayload {
  hypeCopy?: unknown;
  imagePrompt?: unknown;
}

/**
 * Prompt del póster estructurado: UNA sola llamada a `GEMINI_TEXT_MODEL`
 * (default `gemini-3.5-flash-lite`) que devuelve un JSON con `hypeCopy`
 * (español, < 220 caracteres, presentación épica/divertida de la escuadra) e
 * `imagePrompt` (inglés, 300–450 caracteres, los campeones REALES de League
 * of Legends posando juntos como escuadrón en Summoner's Rift, estilo splash
 * art épico de Runaterra, sin texto en la imagen).
 */
export function buildSquadContentPrompt(request: SquadContentRequest): string {
  const memberLines = request.members.map((member, index) => {
    const champions =
      member.champions.length > 0
        ? member.champions.join(', ')
        : 'sin campeón main conocido';
    return `${index + 1}. Rol ${member.roleLabel}: ${member.riotId} — ${member.rankText}. Campeones principales: ${champions}.`;
  });
  const noteLine = request.note?.trim()
    ? ` Nota del creador: "${truncate(request.note.trim(), 100)}".`
    : '';
  return [
    'Eres el narrador épico del servidor de Discord de League of Legends "LIGOLEYEN".',
    'Responde UN solo objeto JSON valido (sin markdown y sin texto fuera del JSON) con exactamente dos campos de texto: "hypeCopy" e "imagePrompt".',
    `La sala interactiva /buscar-equipo «${request.mode}» acaba de llenarse con esta escuadra:${noteLine}`,
    ...memberLines,
    'Campo "hypeCopy" (español): UNA frase épica y divertida (máximo 219 caracteres) que presente a la escuadra como el arranque de una final de los Worlds; puede mencionar sus campeones o rangos; sin comillas, sin markdown, sin emojis al inicio y sin mencionar que fue generada por IA.',
    'Campo "imagePrompt" (inglés, 300-450 caracteres): descripción visual precisa para el generador @cf/black-forest-labs/flux-1-schnell; describe a los campeones REALES de League of Legends de la lista (usa sus nombres en inglés) posando juntos como una escuadra heroica en Summoner\'s Rift, estilo splash art épico de Runaterra, iluminación cinematográfica y pintura digital de altísimo detalle; cierra el campo SIEMPRE con: absolutely no text, no letters, no words, no numbers, no logos, no watermarks and no UI elements; pure artwork only.',
  ].join(' ');
}

/** Extrae el objeto JSON tolerando cercas de código y texto residuo. */
function parseSquadJsonPayload(raw: string): SquadJsonPayload | null {
  const cleaned = raw.replace(/```[a-zA-Z]*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as SquadJsonPayload;
  } catch {
    return null;
  }
}

/** Limpia el hype copy: sin comillas, espacios colapsados y < 220 caracteres. */
function sanitizeHypeCopy(text: string): string | null {
  const clean = text
    .replace(/^["'«»“”]+|["'«»“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  return truncate(clean, MAX_HYPE_LENGTH);
}

/** Resuelve el `imagePrompt`: se exige contenido razonable (>= 100 chars). */
function resolveSquadImagePrompt(raw: unknown): string | null {
  const cleaned =
    typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (cleaned.length >= 100) return cleaned.slice(0, 450);
  return null;
}

/**
 * Genera en UNA sola llamada el `hypeCopy` y el `imagePrompt` del póster de
 * la escuadra con `GEMINI_TEXT_MODEL` (default `gemini-3.5-flash-lite`),
 * pidiendo JSON estructurado (`responseMimeType` + `responseSchema`; si el
 * modelo la rechaza con 400 se reintenta solo con `responseMimeType`). Si el
 * modelo configurado devuelve 404, intenta UNA vez con `gemini-3-flash-preview`.
 * Nunca lanza: ante cualquier fallo loguea WARN y devuelve null (el orquestador
 * del póster usa sus respaldos locales).
 */
export async function generateSquadContent(
  config: AppConfig,
  request: SquadContentRequest,
): Promise<SquadContent | null> {
  if (!isGeminiEnabled(config)) return null;

  const prompt = buildSquadContentPrompt(request);
  const models =
    config.geminiTextModel === GEMINI_ROAST_FALLBACK_MODEL
      ? [config.geminiTextModel]
      : [config.geminiTextModel, GEMINI_ROAST_FALLBACK_MODEL];

  for (let index = 0; index < models.length; index += 1) {
    const model = models[index] as string;
    try {
      let data: GeminiGenerateContentResponse;
      try {
        data = await callGenerateContent(config, model, {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.9,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'object',
              properties: {
                hypeCopy: { type: 'string' },
                imagePrompt: { type: 'string' },
              },
              required: ['hypeCopy', 'imagePrompt'],
            },
          },
        });
      } catch (error) {
        // Despliegues que rechazan `responseSchema` (400): reintenta una vez
        // con JSON forzado solo por `responseMimeType`.
        if (error instanceof GeminiApiError && error.status === 400) {
          data = await callGenerateContent(config, model, {
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9, responseMimeType: 'application/json' },
          });
        } else {
          throw error;
        }
      }

      const raw = extractText(data);
      if (!raw) {
        logger.warn('Google AI Studio devolvió texto vacío para el póster de la escuadra', {
          model,
          blockReason: data.promptFeedback?.blockReason ?? null,
        });
        return null;
      }

      const parsed = parseSquadJsonPayload(raw);
      return {
        hypeCopy: sanitizeHypeCopy(
          typeof parsed?.hypeCopy === 'string' ? parsed.hypeCopy : '',
        ),
        imagePrompt: resolveSquadImagePrompt(parsed?.imagePrompt),
      };
    } catch (error) {
      const isNotFound = error instanceof GeminiApiError && error.status === 404;
      if (isNotFound && index < models.length - 1) {
        logger.info(
          `[squad] ${model} devolvió 404; reintentando una vez con ${models[index + 1]}`,
          { model, fallback: models[index + 1] },
        );
        continue;
      }
      logGeminiFailure('squad', model, error);
      return null;
    }
  }
  return null;
}
