import { InvalidRiotIdError } from './errors.js';

/** Normaliza nombres para búsquedas: sin tildes, minúsculas y solo letras/números. */
export function normalizeLookup(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** Escapa caracteres con significado en Markdown dentro de nombres escritos por usuarios. */
export function escapeMarkdown(value: string): string {
  return value.replace(/([\\*_~`|>\[\]()])/g, '\\$1');
}

/** Longitud máxima de la descripción pública del perfil comunitario. */
export const BIO_PERFIL_MAX_CHARS = 280;

/**
 * Sanea la descripción pública del perfil comunitario (comando `/perfil-bio`
 * y `POST /api/profiles/bio` del portal web):
 *
 * - Recorta y colapsa espacios/newlines consecutivos.
 * - Elimina menciones de Discord (`<@id>`, `<@!id>`, `<@&rol>`, `<#canal>`,
 *   `@everyone`, `@here` y `@usuario`) para que la bio nunca pingue a nadie
 *   en el portal ni en Discord.
 * - Elimina URLs y los caracteres de control de Markdown (`` ` ``, `*`, `_`,
 *   `~`, `|`, `>`), evitando inyección de formato en la web pública.
 * - Quita caracteres de control y trunca a `maxChars` (280 por defecto).
 *
 * Devuelve `null` si el resultado queda vacío (el perfil se queda sin
 * descripción). Es una función pura: la prueban las unitarias y la consumen
 * el comando de Discord y la API del portal.
 */
export function sanearDescripcionPerfil(
  valor: string,
  maxChars: number = BIO_PERFIL_MAX_CHARS,
): string | null {
  const sinControl = valor.replace(/[\u0000-\u001F\u007F]/g, ' ');
  const sinMenciones = sinControl
    .replace(/<@!?\d+>/g, ' ')
    .replace(/<@&\d+>/g, ' ')
    .replace(/<#\d+>/g, ' ')
    .replace(/@everyone\b/gi, ' ')
    .replace(/@here\b/gi, ' ')
    .replace(/(^|\s)@[\w.]+/g, '$1');
  const sinUrls = sinMenciones.replace(/https?:\/\/\S+/gi, ' ');
  const sinMarkdown = sinUrls.replace(/[`*_~|>]/g, '');
  const colapsado = sinMarkdown.replace(/\s+/g, ' ').trim();
  if (!colapsado) return null;
  return colapsado.slice(0, maxChars).trimEnd();
}

export interface RiotIdParts {
  gameName: string;
  tagLine: string;
}

export function parseRiotId(raw: string): RiotIdParts {
  const value = raw.trim();
  const separator = value.lastIndexOf('#');
  if (separator <= 0 || separator === value.length - 1) {
    throw new InvalidRiotIdError();
  }

  const gameName = value.slice(0, separator).trim();
  // El TAG admite espacios internos (p. ej. "x ZOE"); colapsa dobles y recorta.
  const tagLine = value.slice(separator + 1).trim().replace(/ {2,}/g, ' ');
  if (gameName.length === 0 || gameName.length > 16 || !/^[A-Za-z0-9 ]{3,5}$/.test(tagLine)) {
    throw new InvalidRiotIdError();
  }

  return { gameName, tagLine };
}

export function hashSeed(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Elige un elemento al azar de una lista (frases sarcásticas variadas). */
export function pickRandom<T>(items: readonly T[]): T {
  if (items.length === 0) throw new Error('pickRandom: la lista está vacía');
  return items[Math.floor(Math.random() * items.length)] as T;
}
