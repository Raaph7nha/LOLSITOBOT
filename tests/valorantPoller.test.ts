import { describe, expect, it } from 'vitest';
import type { CacheService } from '../src/services/cacheService.js';
import { RiotApiError } from '../src/services/riot/riotApiError.js';
import type { ValorantClient } from '../src/services/valorant/valorantClient.js';
import { ValorantService } from '../src/services/valorant/valorantService.js';
import { claveDedupPorJugador } from '../src/workers/valorantWorker.js';

/**
 * Cliente HenrikDev falso: registra cada path consultado y responde lo dado.
 * La caché falsa ejecuta siempre la función de carga (sin caché), así las
 * pruebas ven el endpoint que se consultarían de verdad.
 */
function crearServicioFake(respuesta: unknown = { status: 200, data: [] }) {
  const paths: string[] = [];
  const client = {
    request: async <T>(path: string): Promise<T> => {
      paths.push(path);
      return respuesta as T;
    },
  };
  const cache = {
    getOrSet: async <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn(),
  };
  const servicio = new ValorantService(
    client as unknown as ValorantClient,
    cache as unknown as CacheService,
    'latam',
  );
  return { servicio, paths };
}

describe('getMatchHistory: endpoint prioritario por PUID', () => {
  it('usa v3/by-puuid/matches cuando hay targetPuuid (sobrevive a cambios de nick)', async () => {
    const { servicio, paths } = crearServicioFake();
    // PUID con formato UUID estándar (los PUUID de VALORANT son UUIDv4).
    const puuid = '3f1a2b4c-5d6e-4f70-8192-a3b4c5d6e7f8';
    await servicio.getMatchHistory('R4phツ', '0523', 5, puuid, true);
    expect(paths).toEqual([`/valorant/v3/by-puuid/matches/latam/${puuid}?size=5`]);
  });

  it('sin PUID consulta name+TAG normalizado a NFC + encodeURIComponent', async () => {
    const { servicio, paths } = crearServicioFake();
    // 'RaphÁ' en NFD (descompuesto: A + acento combinante): la consulta debe
    // normalizarlo a NFC para que la misma cuenta no genere dos endpoints.
    await servicio.getMatchHistory('RaphA\u0301', 'x ZOE', 10, null, true);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toContain('/valorant/v3/matches/latam/');
    expect(paths[0]).toContain(encodeURIComponent('Raph\u00C1')); // 'RaphÁ' NFC
    expect(paths[0]).toContain(encodeURIComponent('x ZOE'));
    expect(paths[0]).toContain('size=10');
  });

  it('un nick con katakana (ツ) se codifica sin romperse', async () => {
    const { servicio, paths } = crearServicioFake();
    await servicio.getMatchHistory('R4ph\u30C4', '0523', 5, null, true);
    expect(paths[0]).toContain('/valorant/v3/matches/latam/');
    expect(paths[0]).toContain(encodeURIComponent('R4ph\u30C4'));
    expect(paths[0]).toContain(encodeURIComponent('0523'));
  });

  it('el 404 de HenrikDev devuelve [] sin lanzar (el ciclo continúa)', async () => {
    const client = {
      request: async (): Promise<never> => {
        throw new RiotApiError({
          kind: 'http',
          endpoint: '/valorant/v3/by-puuid/matches/latam/x',
          status: 404,
          detail: 'Account not found',
        });
      },
    };
    const cache = {
      getOrSet: async <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn(),
    };
    const servicio = new ValorantService(
      client as unknown as ValorantClient,
      cache as unknown as CacheService,
      'latam',
    );
    await expect(servicio.getMatchHistory('x', 'y', 5, 'puuid-x', true)).resolves.toEqual([]);
  });

  it('el size se acota al máximo de HenrikDev (10)', async () => {
    const { servicio, paths } = crearServicioFake();
    await servicio.getMatchHistory('x', 'y', 99, null, true);
    expect(paths[0]).toContain('size=10');
  });
});

describe('claveDedupPorJugador (dedup por match_id + jugador)', () => {
  it('dos miembros del mismo premade tienen claves distintas y estables', () => {
    const claveA = claveDedupPorJugador('m1', 'discord-A');
    const claveB = claveDedupPorJugador('m1', 'discord-B');
    // Misma partida, distintos miembros → claves distintas (cada uno recibe
    // su propio reporte).
    expect(claveA).not.toBe(claveB);
    // Estable para el mismo par (partida, jugador).
    expect(claveDedupPorJugador('m1', 'discord-A')).toBe(claveA);
    // Distinta partida para el mismo jugador → clave distinta.
    expect(claveDedupPorJugador('m2', 'discord-A')).not.toBe(claveA);
  });
});