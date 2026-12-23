import { pluralize, truncate } from '../utils/format.js';

/**
 * Formateador compartido de las publicaciones de LOLSITO en el Canal de Foro
 * en modo galería (`FORUM_GALLERY_CHANNEL_ID` = `#cronicas-grieta`). Lo
 * usan TODAS las publicaciones nuevas —alertas automáticas, `/comentario`,
 * digest anti-spotlight y backfill del historial— para que cada hilo sea
 * identificable y no repita títulos genéricos:
 *
 * - **Título del hilo** (`thread.name`): `<emoji> <RiotId o Nombre> · <KDA o
 *   Racha/LP> <Campeón>`, recortado LIMPIAMENTE a 100 caracteres (corta en
 *   el último espacio razonable, sin dejar separadores colgando y con `…`).
 * - **Embed**: portada con la `secure_url` de Cloudinary, `description` con el
 *   comentario completo de `gemini-3.5-flash-lite` SIN menciones crudas
 *   `<@id>` (sustituidas por el nombre visible del invocador) y `fields`
 *   compactos en línea —`Invocador`, `Campeón`, `KDA`, `Cola / LP` y
 *   `Racha`— solo cuando existan datos reales en el registro/payload.
 * - **Footer**: siempre con la marca `LOLSITO` (sin leyendas de backfill en
 *   publicaciones nuevas).
 */

/** Datos identificatorios y estadísticas opcionales de una publicación. */
export interface ForumCardStats {
  /** Invocador (`GameName#TAG`); null si no se pudo resolver. */
  displayName: string | null;
  /** Campeón de la partida; null si no se pudo resolver. */
  championName: string | null;
  /** KDA limpio (`10/16/13`); null si no hay datos de partida. */
  kda: string | null;
  /** Cola (y LP si existieran): p. ej. `Solo/Dúo`; null si no hay datos. */
  queueLp: string | null;
  /** Racha legible (p. ej. `4 derrotas seguidas`); null si no aplica. */
  streak: string | null;
}

/** Estadísticas vacías (publicación sin datos identificatorios). */
export const EMPTY_FORUM_CARD_STATS: ForumCardStats = {
  displayName: null,
  championName: null,
  kda: null,
  queueLp: null,
  streak: null,
};

/**
 * Recorta un título de hilo de forma LIMPIA a `maxLength` caracteres
 * (default 100, límite de Discord): corta en el último espacio cuando es
 * razonable (no parte palabras ni números), elimina separadores colgantes
 * (`·`, `-`, `…`) y cierra con `…`.
 */
export function truncateForumTitle(name: string, maxLength = 100): string {
  const clean = name.replace(/\s{2,}/g, ' ').trim();
  if (clean.length <= maxLength) return clean;

  const cut = clean.slice(0, maxLength - 1);
  const lastSpace = cut.lastIndexOf(' ');
  // Solo corta en el espacio si no deja un trozo absurdamente corto.
  const base = lastSpace > maxLength * 0.5 ? cut.slice(0, lastSpace) : cut;
  const trimmed = base.replace(/[\s·•\-–—]+$/, '');
  return `${trimmed}…`;
}

/**
 * Título del hilo: `<emoji> <RiotId o Nombre> · <KDA o Racha/LP> <Campeón>`.
 * El segmento central usa el primer dato disponible (KDA → racha → cola/LP);
 * sin datos identificatorios cae a `fallbackName` (título genérico último
 * recurso). Siempre ≤ `maxLength` caracteres y con recorte limpio.
 */
export function buildForumThreadName(
  emoji: string,
  stats: ForumCardStats,
  fallbackName: string,
  maxLength = 100,
): string {
  const head = stats.displayName?.trim() || null;
  const mid = stats.kda?.trim() || stats.streak?.trim() || stats.queueLp?.trim() || null;
  const tail = stats.championName?.trim() || null;

  let name: string;
  if (head && mid && tail) name = `${emoji} ${head} · ${mid} ${tail}`;
  else if (head && tail) name = `${emoji} ${head} · ${tail}`;
  else if (head && mid) name = `${emoji} ${head} · ${mid}`;
  else if (head) name = `${emoji} ${head}`;
  else if (mid && tail) name = `${emoji} ${mid} ${tail}`;
  else if (tail) name = `${emoji} ${tail}`;
  else name = fallbackName;

  return truncateForumTitle(name, maxLength);
}

/**
 * Campos compactos EN LÍNEA del embed (`Invocador`, `Campeón`, `KDA`,
 * `Cola / LP`, `Racha`): solo se incluye cada campo cuando su dato existe en
 * el registro/payload. Orden fijo e idéntico en todas las publicaciones.
 */
export function buildForumStatFields(
  stats: ForumCardStats,
): ReadonlyArray<{ name: string; value: string; inline: boolean }> {
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  const displayName = stats.displayName?.trim();
  const championName = stats.championName?.trim();
  const kda = stats.kda?.trim();
  const queueLp = stats.queueLp?.trim();
  const streak = stats.streak?.trim();

  if (displayName) fields.push({ name: 'Invocador', value: displayName, inline: true });
  if (championName) fields.push({ name: 'Campeón', value: championName, inline: true });
  if (kda) fields.push({ name: 'KDA', value: kda, inline: true });
  if (queueLp) fields.push({ name: 'Cola / LP', value: queueLp, inline: true });
  if (streak) fields.push({ name: 'Racha', value: streak, inline: true });
  return fields;
}

/**
 * Texto compacto de estadísticas para listados densos (líneas del digest):
 * `KDA 10/16/13 · Solo/Dúo · 4 derrotas seguidas`. Null si no hay datos.
 */
export function buildForumStatsText(stats: ForumCardStats): string | null {
  const parts: string[] = [];
  const kda = stats.kda?.trim();
  const queueLp = stats.queueLp?.trim();
  const streak = stats.streak?.trim();
  if (kda) parts.push(`KDA ${kda}`);
  if (queueLp) parts.push(queueLp);
  if (streak) parts.push(streak);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Quita menciones crudas del texto de una publicación del foro: `<@id>` se
 * sustituye por el nombre visible del invocador (si se conoce) y
 * `@everyone`/`@here` se eliminan. La description del embed queda sin ping.
 */
export function stripForumMentions(text: string, displayName: string | null): string {
  return text
    .replace(/<@!?\d+>/g, displayName?.trim() || '')
    .replace(/@(everyone|here)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Nombre del hilo del digest: `🌙/📋 Digest LOLSITO · N eventos · M
 * invocadores` (informativo y único por digest, nunca un título genérico
 * repetido). Siempre ≤ 100 caracteres con recorte limpio.
 */
export function buildDigestThreadName(
  night: boolean,
  eventCount: number,
  summonerCount: number,
): string {
  const prefix = night ? '🌙 Digest LOLSITO' : '📋 Digest LOLSITO';
  return truncateForumTitle(
    `${prefix} · ${eventCount} ${pluralize(eventCount, 'evento', 'eventos')} · ` +
      `${summonerCount} ${pluralize(summonerCount, 'invocador', 'invocadores')}`,
  );
}