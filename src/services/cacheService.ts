import type { BotDatabase } from '../db/database.js';
import { logger } from '../utils/logger.js';

interface EntradaMemoria {
  value: unknown;
  expiresAt: number;
}

export interface CacheServiceOptions {
  now?: () => number;
  maxMemoryEntries?: number;
}

export interface CacheReadOptions {
  /** Omite la caché (memoria y base de datos) y fuerza una consulta nueva. */
  force?: boolean;
}

/**
 * Caché de dos niveles: Map en memoria (LRU simple) + tabla `api_cache` en PostgreSQL.
 * Las llamadas concurrentes para la misma clave comparten una única promesa.
 */
export class CacheService {
  private readonly memory = new Map<string, EntradaMemoria>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly maxMemoryEntries: number;

  constructor(
    private readonly database: BotDatabase,
    options: CacheServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.maxMemoryEntries = options.maxMemoryEntries ?? 1_000;
  }

  async get<T>(key: string): Promise<T | null> {
    const now = this.now();
    const inMemory = this.memory.get(key);
    if (inMemory) {
      if (inMemory.expiresAt > now) {
        // Reinsertar mantiene el orden LRU del Map.
        this.memory.delete(key);
        this.memory.set(key, inMemory);
        return inMemory.value as T;
      }
      this.memory.delete(key);
    }

    const stored = await this.database.getCacheEntry(key);
    if (!stored) return null;
    if (stored.expiresAt <= now) {
      await this.database.deleteCacheEntry(key);
      return null;
    }

    try {
      const value: unknown = JSON.parse(stored.valueJson);
      this.remember(key, value, stored.expiresAt);
      return value as T;
    } catch (error) {
      logger.warn('Entrada de caché corrupta; se eliminará', { key, error });
      await this.database.deleteCacheEntry(key);
      return null;
    }
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    const expiresAt = this.now() + Math.max(0, ttlSeconds) * 1_000;
    await this.database.setCacheEntry(key, JSON.stringify(value), expiresAt);
    this.remember(key, value, expiresAt);
  }

  async getOrSet<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
    options: CacheReadOptions = {},
  ): Promise<T> {
    if (!options.force) {
      const cached = await this.get<T>(key);
      if (cached !== null) return cached;
    }

    const pendiente = this.inFlight.get(key);
    if (pendiente) return pendiente as Promise<T>;

    const promise = (async () => {
      const value = await loader();
      await this.set(key, value, ttlSeconds);
      return value;
    })();

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(key);
    }
  }

  clearMemory(): void {
    this.memory.clear();
  }

  private remember(key: string, value: unknown, expiresAt: number): void {
    this.memory.delete(key);
    this.memory.set(key, { value, expiresAt });

    while (this.memory.size > this.maxMemoryEntries) {
      const oldestKey = this.memory.keys().next().value;
      if (oldestKey === undefined) break;
      this.memory.delete(oldestKey);
    }
  }
}
