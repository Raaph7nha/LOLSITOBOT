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
