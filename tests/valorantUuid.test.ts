import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CacheService } from '../src/services/cacheService.js';
import { RiotApiError, esErrorUuidInvalido } from '../src/services/riot/riotApiError.js';
import type { ValorantClient } from '../src/services/valorant/valorantClient.js';
import { isUuidV4OrStandard } from '../src/services/valorant/valorantClient.js';
import { ValorantService } from '../src/services/valorant/valorantService.js';
import type { BotContext } from '../src/types/bot.js';
import type { ValorantMatch } from '../src/services/valorant/valorantService.js';
import { ValorantWorker } from '../src/workers/valorantWorker.js';
import { limpiarThrottleLogs } from '../src/utils/logThrottle.js';
import { logger } from '../src/utils/logger.js';

/**
 * Pruebas del fix de ruido 400 `Invalid UUID/PUUID` (code 43) de HenrikDev:
 * helper `isUuidV4OrStandard`, guards de los endpoints `by-puuid`, detección
 * del error no reintentable, logs throttled y fallback del worker por
 * name+TAG cuando el PUID guardado no es un UUID válido.
 */

/** PUID de VALORANT con formato UUIDv4 estándar. */
const PUID_VALIDO = '3f1a2b4c-5d6e-4f70-8192-a3b4c5d6e7f8';

/** PUID largo "heredado de LoL" (78 caracteres, sin guiones): NO es UUID. */
const PUID_LOL_LARGO =
  'E8b3c1d2a4f6e8b0c2d4a6f8e0b2c4d6a8f0e2b4c6d8a0f2e4b6c8d0a2f4e6b8c0d2e4';

beforeEach(() => {
  limpiarThrottleLogs();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Cliente HenrikDev falso: registra paths; opcionalmente lanza un error dado. */
function crearClienteFake(error?: RiotApiError) {
  const paths: string[] = [];
  const client = {
    request: async <T>(path: string): Promise<T> => {
      paths.push(path);
      if (error) throw error;
      return { status: 200, data: null } as T;
    },
  };
  return { client, paths };
}

const cacheFake = {
  getOrSet: async <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn(),
};

describe('isUuidV4OrStandard', () => {
  it('acepta UUIDs estándar (v4, mayúsculas o minúsculas, con espacios)', () => {
    expect(isUuidV4OrStandard(PUID_VALIDO)).toBe(true);
    expect(isUuidV4OrStandard(PUID_VALIDO.toUpperCase())).toBe(true);
    expect(isUuidV4OrStandard(`  ${PUID_VALIDO}  `)).toBe(true);
    // Cualquier versión estándar cumple el formato 8-4-4-4-12.
    expect(isUuidV4OrStandard('a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d')).toBe(true);
  });

  it('rechaza PUUIDs de LoL heredados, cadenas vacías y formatos inválidos', () => {
    // El caso real del bug: PUUID largo de LoL guardado en un campo VALORANT.
    expect(isUuidV4OrStandard(PUID_LOL_LARGO)).toBe(false);
    expect(isUuidV4OrStandard('')).toBe(false);
    expect(isUuidV4OrStandard(null)).toBe(false);
    expect(isUuidV4OrStandard(undefined)).toBe(false);
    expect(isUuidV4OrStandard('puuid-abc-123')).toBe(false);
    expect(isUuidV4OrStandard('3f1a2b4c5d6e4f708192a3b4c5d6e7f8')).toBe(false); // sin guiones
    expect(isUuidV4OrStandard('3f1a2b4c-5d6e-4f70-8192-a3b4c5d6e7f88')).toBe(false); // grupo final largo
    expect(isUuidV4OrStandard('3f1a2b4c-5d6e-4f70-8192-a3b4c5d6e7g8')).toBe(false); // caracter no hex
    expect(isUuidV4OrStandard(123 as unknown as string)).toBe(false);
  });
});

describe('esErrorUuidInvalido (400 code 43 no reintentable)', () => {
  it('detecta el 400 por código interno 43', () => {
    const error = new RiotApiError({
      kind: 'http',
      endpoint: '/valorant/v1/by-puuid/account/x',
      status: 400,
      detail: 'Bad request',
      code: 43,
    });
    expect(esErrorUuidInvalido(error)).toBe(true);
  });

  it('detecta el 400 por mensaje "Invalid UUID/PUUID" aunque no traiga code', () => {
    const error = new RiotApiError({
      kind: 'http',
      endpoint: '/valorant/v1/by-puuid/account/x',
      status: 400,
      detail: 'Invalid UUID/PUUID',
    });
    expect(esErrorUuidInvalido(error)).toBe(true);
  });

  it('no confunde otros 400, 404 u otros errores', () => {
    expect(
      esErrorUuidInvalido(
        new RiotApiError({ kind: 'http', endpoint: '/x', status: 400, detail: 'Rate limited', code: 23 }),
      ),
    ).toBe(false);
    expect(
      esErrorUuidInvalido(
        new RiotApiError({ kind: 'http', endpoint: '/x', status: 404, detail: 'Invalid UUID/PUUID' }),
      ),
    ).toBe(false);
    expect(esErrorUuidInvalido(new Error('caída de red'))).toBe(false);
    expect(esErrorUuidInvalido(null)).toBe(false);
  });
});

describe('ValorantService con identificadores inválidos', () => {
  it('getAccountByPuuid OMITE la llamada por PUUID inválido (sin tocar HenrikDev)', async () => {
    const { client, paths } = crearClienteFake();
    const servicio = new ValorantService(client as unknown as ValorantClient, cacheFake as unknown as CacheService, 'latam');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await expect(servicio.getAccountByPuuid(PUID_LOL_LARGO)).resolves.toBeNull();
    expect(paths).toHaveLength(0); // nunca se llamó al endpoint by-puuid
    expect(warnSpy).toHaveBeenCalledTimes(1); // un único WARN (throttle)

    // Segunda llamada en el mismo proceso: el throttle la deja en DEBUG.
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    await expect(servicio.getAccountByPuuid(PUID_LOL_LARGO)).resolves.toBeNull();
    expect(paths).toHaveLength(0);
    expect(debugSpy).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1); // no se repite el WARN
  });

  it('getAccountByPuuid con PUID válido SÍ consulta y trata el 400 code 43 como null', async () => {
    const { client, paths } = crearClienteFake(
      new RiotApiError({
        kind: 'http',
        endpoint: '/valorant/v1/by-puuid/account/x',
        status: 400,
        detail: 'Invalid UUID/PUUID',
        code: 43,
      }),
    );
    const servicio = new ValorantService(client as unknown as ValorantClient, cacheFake as unknown as CacheService, 'latam');

    await expect(servicio.getAccountByPuuid(PUID_VALIDO)).resolves.toBeNull();
    expect(paths).toHaveLength(1); // el PUID válido sí se consulta
  });

  it('getMatchHistory con targetPuuid inválido cae al endpoint name+TAG', async () => {
    const { client, paths } = crearClienteFake();
    const servicio = new ValorantService(client as unknown as ValorantClient, cacheFake as unknown as CacheService, 'latam');

    await servicio.getMatchHistory('R4phツ', '0523', 5, PUID_LOL_LARGO, true);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toContain('/valorant/v3/matches/latam/');
    expect(paths[0]).not.toContain('by-puuid');
  });

  it('getPlayerRankByPuuid OMITE la llamada por PUID inválido', async () => {
    const { client, paths } = crearClienteFake();
    const servicio = new ValorantService(client as unknown as ValorantClient, cacheFake as unknown as CacheService, 'latam');

    await expect(servicio.getPlayerRankByPuuid(PUID_LOL_LARGO)).resolves.toBeNull();
    expect(paths).toHaveLength(0);
  });
});

// ── Fallback del worker (refresco por name+TAG) ──────────────────────────────

/** Cuenta del poller tal como la ve el worker (misma forma interna). */
interface CuentaPollerFake {
  discordId: string;
  puuid: string;
  riotId: string;
  gameName: string;
  tagLine: string;
}

/** Métodos privados del worker que prueban estas pruebas (acceso tipado). */
interface WorkerInterno {
  refrescarIdentidadValorant(usuario: CuentaPollerFake, context: BotContext): Promise<ValorantMatch[]>;
  refrescarIdentidadPorNombreTag(usuario: CuentaPollerFake, context: BotContext): Promise<ValorantMatch[]>;
}

interface FakesWorker {
  worker: ValorantWorker;
  interno: WorkerInterno;
  context: BotContext;
  database: {
    setValorantPuuid: ReturnType<typeof vi.fn>;
    updateValorantRiotId: ReturnType<typeof vi.fn>;
  };
  valorant: {
    getAccountByRiotId: ReturnType<typeof vi.fn>;
    getMatchHistory: ReturnType<typeof vi.fn>;
    getAccountByPuuid: ReturnType<typeof vi.fn>;
  };
}

function crearWorkerFake(cuenta?: { puuid: string; gameName: string; tagLine: string } | null): FakesWorker {
  const database = {
    setValorantPuuid: vi.fn(async () => undefined),
    updateValorantRiotId: vi.fn(async () => undefined),
  };
  const valorant = {
    getAccountByRiotId: vi.fn(async () =>
      cuenta === null || cuenta === undefined
        ? null
        : { puuid: cuenta.puuid, gameName: cuenta.gameName, tagLine: cuenta.tagLine },
    ),
    getMatchHistory: vi.fn(async (): Promise<ValorantMatch[]> => []),
    getAccountByPuuid: vi.fn(async () => null),
  };
  const context = { database, valorant } as unknown as BotContext;
  const worker = new ValorantWorker({
    client: {},
    context,
    intervalMs: 1,
    historyCount: 5,
  });
  return { worker, interno: worker as unknown as WorkerInterno, context, database, valorant };
}

describe('fallback del worker con PUID inválido', () => {
  /**
   * Cuenta del poller con PUID "heredado de LoL" (inválido). Se recrea en
   * cada prueba: el fallback del worker MUTA el objeto (backfill de PUID y
   * nick), así que compartirlo entre pruebas causaría estados cruzados.
   */
  const crearUsuarioInvalido = (): CuentaPollerFake => ({
    discordId: '1557880079407906909',
    puuid: PUID_LOL_LARGO,
    riotId: 'R4phツ#0523',
    gameName: 'R4phツ',
    tagLine: '0523',
  });

  it('refrescarIdentidadValorant NUNCA llama by-puuid con PUID inválido', async () => {
    const { interno, context, valorant } = crearWorkerFake({ puuid: PUID_VALIDO, gameName: 'nuevo', tagLine: '1234' });
    await interno.refrescarIdentidadValorant(crearUsuarioInvalido(), context);
    expect(valorant.getAccountByPuuid).not.toHaveBeenCalled();
  });

  it('resuelve por name+TAG, hace backfill del PUID y reintenta el historial', async () => {
    const { interno, context, database, valorant } = crearWorkerFake({
      puuid: PUID_VALIDO,
      gameName: 'R4ph',
      tagLine: '9999',
    });
    const usuarioInvalido = crearUsuarioInvalido();

    const resultado = await interno.refrescarIdentidadPorNombreTag(usuarioInvalido, context);

    expect(resultado).toEqual([]); // el historial fake viene vacío
    expect(valorant.getAccountByRiotId).toHaveBeenCalledWith('R4phツ', '0523');
    // Backfill del PUID real de VALORANT (solo campos de VALORANT).
    expect(database.setValorantPuuid).toHaveBeenCalledWith(usuarioInvalido.discordId, PUID_VALIDO);
    // El nick vigente difiere del guardado → se persiste y se reintenta.
    expect(database.updateValorantRiotId).toHaveBeenCalledWith(usuarioInvalido.discordId, 'R4ph#9999');
    expect(valorant.getMatchHistory).toHaveBeenCalledWith('R4ph', '9999', 5, PUID_VALIDO, true);
    // La identidad en memoria queda actualizada para el resto del ciclo.
    expect(usuarioInvalido.puuid).toBe(PUID_VALIDO);
    expect(usuarioInvalido.riotId).toBe('R4ph#9999');
  });

  it('sin cuenta resolvible por name+TAG devuelve [] (ciclo omitido, sin WARN por ciclo)', async () => {
    const spyWarn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { interno, context, database, valorant } = crearWorkerFake(null);
    const usuarioInvalido = crearUsuarioInvalido();

    const primera = await interno.refrescarIdentidadPorNombreTag(usuarioInvalido, context);
    const segunda = await interno.refrescarIdentidadPorNombreTag(usuarioInvalido, context);

    expect(primera).toEqual([]);
    expect(segunda).toEqual([]);
    expect(valorant.getMatchHistory).not.toHaveBeenCalled();
    expect(database.setValorantPuuid).not.toHaveBeenCalled();
    // Throttle: solo el primer intento loguea WARN; el segundo cae a DEBUG.
    expect(spyWarn).toHaveBeenCalledTimes(1);
  });

  it('con PUID válido mantiene el flujo original (consulta por PUID)', async () => {
    const { interno, context, valorant } = crearWorkerFake();
    const usuarioValido: CuentaPollerFake = { ...crearUsuarioInvalido(), puuid: PUID_VALIDO };
    await interno.refrescarIdentidadValorant(usuarioValido, context);
    expect(valorant.getAccountByPuuid).toHaveBeenCalledWith(PUID_VALIDO);
    expect(valorant.getAccountByRiotId).not.toHaveBeenCalled();
  });
});
