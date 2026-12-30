import { ANTI_TEXT_RULE, IMAGE_PROMPT_CLOSING } from './geminiService.js';

/**
 * Builder MODULAR de prompts de imagen para crónicas/tarjetas de LoL
 * (Cloudflare Workers AI). Compone el prompt en bloques independientes:
 *
 * 1. Regla anti-texto al frente (`ANTI_TEXT_RULE`): sobrevive a la
 *    truncación a 500 caracteres de `sanitizeImagePrompt`.
 * 2. Identidad EXACTA del campeón: nombre + título oficial de Data Dragon
 *    (cuando se resuelve) y apariencia canónica (rostro, peinado, atuendo,
 *    arma/magia firma, paleta propia) — sin inventar anatomía.
 * 3. Escena de la partida: rol/línea, KDA y resultado (victoria/derrota/
 *    empate) con el mood visual correspondiente.
 * 4. Estética Runaterra/Hextech y composición limpia (sujeto único centrado,
 *    fondo suave, iluminación cinematográfica).
 * 5. REGLAS NEGATIVAS explícitas anti-alucinación: sin cuernos/colas/alas
 *    extra, sin fusión con otros campeones, sin segundo personaje.
 * 6. `Context:` extra (racha, MVP, etc.) y cierre obligatorio.
 *
 * El prompt viaja SIEMPRE en inglés (regla del repo: los prompts de modelos
 * de IA externos se mantienen en inglés por la calidad del resultado); los
 * comentarios y nombres del código quedan en español.
 */

/** Resultado de partida que cambia el mood visual del prompt. */
export type ResultadoCronica = 'victoria' | 'derrota' | 'empate';

/** Datos que recibe el builder (todo opcional excepto el campeón). */
export interface DatosCronicaLoL {
  /** Nombre del campeón tal cual llega del catálogo/report. */
  championName: string;
  /** Título/epíteto oficial de Data Dragon (null si no se pudo resolver). */
  tituloDataDragon?: string | null;
  /** Rol/línea jugada (top, jungle, mid, adc, support). */
  rol?: string | null;
  /** KDA de la partida (p. ej. `8/2/11`). */
  kda?: string | null;
  /** Resultado de la partida; si falta, se usa `win` como fallback. */
  resultado?: ResultadoCronica | null;
  /** Victoria (true) o derrota (false); mood de respaldo sin `resultado`. */
  win?: boolean | null;
  /** Contexto extra (racha, MVP, tilt…): viaja como `Context: …`. */
  contextHint?: string | null;
}

/**
 * Reglas negativas EXPLÍCITAS anti-alucinación: los modelos de imagen tienden
 * a añadir cuernos/colas/alas inventados o a fundir al campeón con otros
 * personajes. Se enuncian de forma directa porque Flux no acepta un campo
 * `negative_prompt` (solo el fallback phoenix-1.0 lo recibe en el body).
 */
export const REGLAS_NEGATIVAS_CRONICA_LOL =
  'NEGATIVE RULES: single character only, no second character, no extra horns beyond the canonical design, no tail beyond the canonical design, no wings beyond the canonical design, no fusion, merging or mixing with other champions, no invented armor or costume pieces, no game logo, no map names, no text or letters.';

/** Mood visual por resultado (victoria/derrota/empate). */
const MOODS_RESULTADO: Record<ResultadoCronica, string> = {
  victoria: 'triumphant victorious dynamic pose, golden rim light, trophy glow',
  derrota: 'battered unbroken stance, rain and embers, dramatic low-key cinematic light',
  empate: 'steadfast determined stance, balanced cool light, tense atmosphere',
};

/** Resuelve el mood a partir de `resultado` o, en su defecto, de `win`. */
function moodPara(datos: DatosCronicaLoL): string {
  if (datos.resultado !== null && datos.resultado !== undefined) {
    return MOODS_RESULTADO[datos.resultado];
  }
  if (datos.win === true) return MOODS_RESULTADO.victoria;
  if (datos.win === false) return MOODS_RESULTADO.derrota;
  return MOODS_RESULTADO.empate;
}

/** Longitud máxima del `contextHint` incorporado al prompt (caracteres). */
const CONTEXT_HINT_MAX_LEN = 100;

/**
 * Construye el prompt completo de la crónica/tarjeta de LoL. Determinista:
 * las mismas entradas producen el mismo prompt (la caché `event_banners` y
 * las pruebas lo dependen).
 */
export function construirPromptCronicaLoL(datos: DatosCronicaLoL): string {
  const champion = datos.championName.trim();
  const titulo = datos.tituloDataDragon?.trim();
  const partes: string[] = [ANTI_TEXT_RULE];

  // 2) Identidad EXACTA del campeón (apariencia canónica de Data Dragon).
  partes.push(
    `Single character portrait of Champion "${champion}"` +
      (titulo ? `, ${titulo}` : '') +
      ' of Runaterra, the one and only subject. ' +
      'Exact canonical appearance from official champion artwork described LITERALLY: physical materials (pure energy, stone, chains, mist, void flesh, beast or construct form as applicable), canonical silhouette, outfit or body form, signature weapon or magic energy, personal color palette. ' +
      'When the champion is non-humanoid, elemental, undead or a construct, render its literal form with NO human skin, face or body. ' +
      'Do not invent anatomy, horns, tails or costume details.',
  );

  // 3) Escena de la partida: rol + KDA + mood del resultado.
  const escena: string[] = [];
  if (datos.rol?.trim()) escena.push(`playing the ${datos.rol.trim().toLowerCase()} role`);
  if (datos.kda?.trim()) escena.push(`final score ${datos.kda.trim()}`);
  escena.push(moodPara(datos));
  partes.push(`Scene: ${escena.join(', ')}.`);

  // 4) Estética Runaterra/Hextech y composición limpia.
  partes.push(
    'Runaterra hextech aesthetic, clean uncluttered composition, single centered subject, ' +
      'soft gradient background, cinematic painterly lighting, epic high-detail digital key art.',
  );

  // 5) Reglas negativas explícitas anti-alucinación.
  partes.push(REGLAS_NEGATIVAS_CRONICA_LOL);

  // 6) Contexto extra (racha, MVP, tilt…) al final, tras las reglas negativas.
  const hint = datos.contextHint?.trim();
  if (hint) partes.push(`Context: ${hint.slice(0, CONTEXT_HINT_MAX_LEN)}.`);

  // Cierre obligatorio (coincide con el exigido a Gemini).
  partes.push(IMAGE_PROMPT_CLOSING);

  return partes.join(' ');
}

/** Longitud máxima del prompt en los logs de Render (caracteres). */
export const PROMPT_LOG_MAX_LEN = 300;

/**
 * Sanitiza/trunca un prompt para LOGS estructurados (no para el envío al
 * modelo): colapsa saltos de línea/tabs/espacios múltiples y recorta a
 * `maxLen` (300 por defecto) marcando los caracteres omitidos. Así el log
 * muestra de qué va cada generación sin saturar los logs de Render. Nunca
 * devuelve vacío (marcador `'(vacío)'` para entradas sin contenido).
 */
export function sanitizarPromptParaLog(
  prompt: string,
  maxLen: number = PROMPT_LOG_MAX_LEN,
): string {
  const limpio = prompt
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!limpio) return '(vacío)';
  if (limpio.length <= maxLen) return limpio;
  return `${limpio.slice(0, maxLen)}… [+${limpio.length - maxLen} caracteres]`;
}