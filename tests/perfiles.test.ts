import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CacheService } from '../src/services/cacheService.js';
import { RiotService } from '../src/services/riot/riotService.js';
import type { RiotClient } from '../src/services/riot/riotClient.js';
import type { AppServices } from '../src/services/index.js';
import type { LinkedAccount } from '../src/types/app.js';
import type { RankSnapshot } from '../src/types/riot.js';
import { HttpError } from '../src/web/http.js';
import type { WebContext } from '../src/web/context.js';
import {
  construirCuentasDeMiembro,
  construirListaPerfiles,
  handleProfileBioUpdate,
  handleProfilesDetail,
  handleProfilesList,
  type InfoMiembroDiscord,
} from '../src/web/profileRoutes.js';
import { sanearDescripcionPerfil } from '../src/utils/text.js';
import { createSessionPayload, signSessionToken } from '../src/web/session.js';
import { construirRutas } from '../src/web/server.js';

/**
 * Pruebas de la sección pública de Perfiles y Scouting de la comunidad:
 *
 * - saneamiento de la descripción (`sanearDescripcionPerfil`),
 * - construcción del listado con múltiples cuentas vinculadas (LoL principal +
 *   secundaria + VALORANT) y sus rangos desde `rank_state`/`valorant_rank_state`,
 * - filtros `q` y `juego` de `GET /api/profiles`,
 * - detalle `GET /api/profiles/:discordId` (Top 3 + historial paginado) y la
 *   caché en memoria/Neon del Top 3 de maestría (una sola llamada a Riot),
 * - `POST /api/profiles/bio` (sesión obligatoria, saneado y vínculo previo).
 */

const SECRETO = 'secreto-de-prueba';
const DISCORD_ID_A = '1557880079407906909';
const DISCORD_ID_B = '1557880079407906910';

// ── Fábricas de datos ───────────────────────────────────────────────────────

function cuentaFake(opciones: Partial<LinkedAccount> = {}): LinkedAccount {
  return {
    discordId: DISCORD_ID_A,
    puuid: 'pu-lol-1',
    gameName: 'Faker',
    tagLine: 'KR1',
    historyInitialized: true,
    linkedAt: '2026-01-01T00:00:00.000Z',
    linkedByDiscordId: null,
    linkDmNotifiedAt: null,
    alertMode: 'normal',
    valorantRiotId: null,
    valorantPuuid: null,
    valorantEnabled: false,
    lolSecondaryPuuid: null,
    lolSecondaryGameName: null,
    lolSecondaryTagLine: null,
    profileBio: null,
    ...opciones,
  };
}

/** Miembro A: LoL principal + LoL secundaria + VALORANT propia. */
function cuentaCompleta(): LinkedAccount {
  return cuentaFake({
    discordId: DISCORD_ID_A,
    profileBio: 'Mid laner desdeSeason 10',
    valorantRiotId: 'Jugadora#LAT',
    valorantPuuid: 'pu-val-1',
    valorantEnabled: true,
    lolSecondaryPuuid: 'pu-lol-2',
    lolSecondaryGameName: 'Alter',
    lolSecondaryTagLine: 'EGO',
  });
}

/** Miembro B: solo LoL principal (sin VALORANT). */
function cuentaSoloLol(): LinkedAccount {
  return cuentaFake({
    discordId: DISCORD_ID_B,
    puuid: 'pu-lol-3',
    gameName: 'OtroJugador',
    tagLine: 'LA1',
  });
}

function rangoFake(puuid: string, queueType: RankSnapshot['queueType'], tier: string): RankSnapshot {
  return {
    puuid,
    queueType,
    tier,
    division: tier === 'GOLD' ? 'II' : 'I',
    leaguePoints: 45,
    wins: 30,
    losses: 27,
  };
}

const RANKS_LOL: RankSnapshot[] = [
  rangoFake('pu-lol-1', 'RANKED_SOLO_5x5', 'GOLD'),
  rangoFake('pu-lol-2', 'RANKED_SOLO_5x5', 'EMERALD'),
  rangoFake('pu-lol-2', 'RANKED_FLEX_SR', 'PLATINUM'),
  rangoFake('pu-lol-3', 'RANKED_SOLO_5x5', 'IRON'),
];

const MASTERIAS_FAKE = [
  { puuid: 'pu-lol-1', championId: 157, championLevel: 7, championPoints: 120_000 },
  { puuid: 'pu-lol-1', championId: 4, championLevel: 6, championPoints: 90_000 },
  { puuid: 'pu-lol-1', championId: 103, championLevel: 5, championPoints: 70_000 },
];

/**
 * Base de datos falsa en memoria con la semántica relevante de Neon para la
 * sección de perfiles: filas de `linked_users`, `rank_state`,
 * `valorant_rank_state`, historiales paginados y la tabla `api_cache` (para la
 * caché de dos niveles de `CacheService`).
 */
class FalsoBaseDatosPerfiles {
  readonly filas = new Map<string, LinkedAccount>();
  readonly cache = new Map<string, { valueJson: string; expiresAt: number }>();
  readonly partidasLol = new Map<string, Array<Record<string, unknown>>>();
  readonly partidasValorant = new Map<string, Array<Record<string, unknown>>>();
  readonly biosGuardadas: Array<{ discordId: string; bio: string | null }> = [];

  async listAllLinkedAccounts(): Promise<LinkedAccount[]> {
    return [...this.filas.values()];
  }

  async getLinkedAccountByDiscordId(discordId: string): Promise<LinkedAccount | null> {
    return this.filas.get(discordId) ?? null;
  }

  async listRankStates(queueType: string): Promise<RankSnapshot[]> {
    return RANKS_LOL.filter((rango) => rango.queueType === queueType);
  }

  async getValorantRankState(puuid: string): Promise<{ tier: string; rankTier: number; updatedAt: string } | null> {
    if (puuid !== 'pu-val-1') return null;
    return { tier: 'Platino', rankTier: 45, updatedAt: '2026-12-30T00:00:00.000Z' };
  }

  async updateProfileBio(discordId: string, bio: string | null): Promise<void> {
    this.biosGuardadas.push({ discordId, bio });
    const fila = this.filas.get(discordId);
    if (fila) fila.profileBio = bio;
  }

  async listMatchHistoryPaginado(
    puuid: string,
    limite: number,
    offset = 0,
  ): Promise<{ partidas: Array<Record<string, unknown>>; total: number }> {
    const todas = this.partidasLol.get(puuid) ?? [];
    return { partidas: todas.slice(offset, offset + limite), total: todas.length };
  }

  async listValorantMatchHistoryPaginado(
    puuid: string,
    limite: number,
    offset = 0,
  ): Promise<{ partidas: Array<Record<string, unknown>>; total: number }> {
    const todas = this.partidasValorant.get(puuid) ?? [];
    return { partidas: todas.slice(offset, offset + limite), total: todas.length };
  }

  // ── Tabla api_cache (la consume CacheService) ──
  async getCacheEntry(key: string): Promise<{ valueJson: string; expiresAt: number } | null> {
    const entrada = this.cache.get(key);
    if (!entrada || entrada.expiresAt <= Date.now()) return null;
    return entrada;
  }

  async setCacheEntry(key: string, valueJson: string, expiresAt: number): Promise<void> {
    this.cache.set(key, { valueJson, expiresAt });
  }

  async deleteCacheEntry(key: string): Promise<void> {
    this.cache.delete(key);
  }
}

/** Catálogo Data Dragon falso con los campeones de las maestrías fake. */
const ddragonFalso = {
  getChampionCatalog: async () => ({
    list: [],
    byKey: new Map([
      [
        157,
        {
          id: 'Yone',
          key: 157,
          name: 'Yone',
          title: 'el no muerto',
          tags: [],
          iconUrl: 'https://ddragon.leagueoflegends.com/cdn/14.24.1/img/champion/Yone.png',
          splashUrl: '',
          aliases: [],
        },
      ],
      [
        4,
        {
          id: 'TwistedFate',
          key: 4,
          name: 'Twisted Fate',
          title: '',
          tags: [],
          iconUrl: 'https://ddragon.leagueoflegends.com/cdn/14.24.1/img/champion/TwistedFate.png',
          splashUrl: '',
          aliases: [],
        },
      ],
      [
        103,
        {
          id: 'Ahri',
          key: 103,
          name: 'Ahri',
          title: '',
          tags: [],
          iconUrl: 'https://ddragon.leagueoflegends.com/cdn/14.24.1/img/champion/Ahri.png',
          splashUrl: '',
          aliases: [],
        },
      ],
    ]),
    byAlias: new Map(),
  }),
};

interface CtxPerfiles {
  ctx: WebContext;
  bd: FalsoBaseDatosPerfiles;
  llamadasRiot: string[];
}

/**
 * Construye un `WebContext` falso con: `RiotService` REAL (para que la caché de
 * maestrías pase por `CacheService` en memoria + `api_cache` falsa) sobre un
 * cliente Riot falso que cuenta las llamadas, `DdragonService` y
 * `ProfileService` falsos y sin cliente de Discord (miembros con fallback).
 */
function construirCtx(): CtxPerfiles {
  const bd = new FalsoBaseDatosPerfiles();
  bd.filas.set(DISCORD_ID_A, cuentaCompleta());
  bd.filas.set(DISCORD_ID_B, cuentaSoloLol());

  const llamadasRiot: string[] = [];
  const clienteRiotFalso = {
    requestPlatform: vi.fn(async (path: string) => {
      llamadasRiot.push(path);
      return MASTERIAS_FAKE;
    }),
  } as unknown as RiotClient;

  const cache = new CacheService(bd as never);
  const riot = new RiotService(clienteRiotFalso, cache, 'la1', 'americas');

  const profilesFalso = {
    getValorantTopAgentes: vi.fn(async () => [
      { nombre: 'Jett', partidas: 12, iconoUrl: 'https://valorant-api.com/Jett.png' },
      { nombre: 'Sova', partidas: 8, iconoUrl: 'https://valorant-api.com/Sova.png' },
      { nombre: 'Breach', partidas: 5, iconoUrl: null },
    ]),
  };

  const ctx = {
    config: {
      discordGuildId: 'guild-1',
      webOrigin: 'http://localhost:5173',
      discordClientSecret: SECRETO,
    },
    services: {
      database: bd,
      cache,
      riot,
      ddragon: ddragonFalso,
      profiles: profilesFalso,
    } as unknown as AppServices,
    client: null,
  } as unknown as WebContext;

  return { ctx, bd, llamadasRiot };
}

// ── Helpers HTTP ────────────────────────────────────────────────────────────

interface RespuestaCapturada {
  status: number;
  body: Record<string, unknown> | null;
}

function crearRespuesta(): { res: ServerResponse; captura: RespuestaCapturada } {
  const captura: RespuestaCapturada = { status: 0, body: null };
  const res = {
    writeHead: (status: number) => {
      captura.status = status;
      return res;
    },
    end: (cuerpo?: string) => {
      captura.body = cuerpo ? (JSON.parse(cuerpo) as Record<string, unknown>) : null;
    },
    setHeader: () => res,
  } as unknown as ServerResponse;
  return { res, captura };
}

/** Petición JSON con body iteriable (readJsonBody hace `for await` sobre ella). */
function crearPeticion(
  metodo: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): IncomingMessage {
  const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : [];
  return {
    method: metodo,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  } as unknown as IncomingMessage;
}

/** Ejecuta un handler capturando el `HttpError` que llegara a lanzar. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function ejecutar(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (...args: any[]) => Promise<void>,
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ...args: any[]
): Promise<HttpError | null> {
  try {
    await handler(ctx, req, res, ...args);
    return null;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
}

function tokenSesion(discordId: string): string {
  return signSessionToken(
    createSessionPayload({ id: discordId, username: 'rafita', avatar: null }, true),
    SECRETO,
  );
}

// ── Saneamiento de la descripción ───────────────────────────────────────────

describe('sanearDescripcionPerfil', () => {
  it('elimina menciones de Discord (usuarios, roles, canales, @everyone/@here)', () => {
    expect(sanearDescripcionPerfil('Hola <@123456789012345678> y @everyone')).toBe('Hola y');
    expect(sanearDescripcionPerfil('ven <@&123456789012345678> y <#123456789012345678>')).toBe('ven y');
    expect(sanearDescripcionPerfil('alerta @here ahora')).toBe('alerta ahora');
  });

  it('elimina URLs y caracteres de Markdown', () => {
    expect(sanearDescripcionPerfil('mira https://evil.com/ejemplo y **esto** `_code_`')).toBe(
      'mira y esto code',
    );
    expect(sanearDescripcionPerfil('tablas | con > citas ~tachado~')).toBe('tablas con citas tachado');
  });

  it('colapsa espacios/newlines y recorta', () => {
    expect(sanearDescripcionPerfil('  hola   mundo\n\nmundo  ')).toBe('hola mundo mundo');
  });

  it('trunca a la longitud máxima (280 por defecto)', () => {
    const larga = 'a'.repeat(400);
    expect(sanearDescripcionPerfil(larga)).toHaveLength(280);
    expect(sanearDescripcionPerfil(larga, 50)).toHaveLength(50);
  });

  it('devuelve null si el resultado queda vacío', () => {
    expect(sanearDescripcionPerfil('   ')).toBeNull();
    expect(sanearDescripcionPerfil('@everyone')).toBeNull();
    expect(sanearDescripcionPerfil('https://solo-un-enlace.com')).toBeNull();
  });

  it('conserva texto normal con acentos y emojis', () => {
    expect(sanearDescripcionPerfil('Soy ⚔️ mid de Esmeralda, juego de tarde 🌙')).toBe(
      'Soy ⚔️ mid de Esmeralda, juego de tarde 🌙',
    );
  });
});

// ── Construcción del listado (función pura) ─────────────────────────────────

describe('construirListaPerfiles', () => {
  function datos() {
    const cuentas = [cuentaCompleta(), cuentaSoloLol()];
    const ranksPorPuuid = new Map([
      ['pu-lol-1', { solo: RANKS_LOL[0]!, flex: null }],
      ['pu-lol-2', { solo: RANKS_LOL[1]!, flex: RANKS_LOL[2]! }],
      ['pu-lol-3', { solo: RANKS_LOL[3]!, flex: null }],
    ]);
    const rankValorantPorPuuid = new Map([
      ['pu-val-1', { tier: 'Platino', rankTier: 45 }],
    ]);
    const miembros = new Map<string, InfoMiembroDiscord>([
      [DISCORD_ID_A, { nombre: 'Rafa Lolen', avatarUrl: 'https://cdn.discordapp.com/avatars/a.png' }],
    ]);
    return { cuentas, ranksPorPuuid, rankValorantPorPuuid, miembros };
  }

  it('incluye las cuentas principal, secundaria y VALORANT con sus rangos', () => {
    const perfiles = construirListaPerfiles(datos(), { q: '', juego: null });
    expect(perfiles).toHaveLength(2);
    const perfilA = perfiles.find((p) => p.discordId === DISCORD_ID_A);
    expect(perfilA?.nombre).toBe('Rafa Lolen');
    expect(perfilA?.bio).toBe('Mid laner desdeSeason 10');
    expect(perfilA?.cuentas.map((c) => c.clave)).toEqual(['lol-principal', 'lol-secundaria', 'valorant']);

    const principal = perfilA?.cuentas[0];
    expect(principal?.riotId).toBe('Faker#KR1');
    expect(principal?.rango.solo?.rank).toContain('Oro');
    const secundaria = perfilA?.cuentas[1];
    expect(secundaria?.riotId).toBe('Alter#EGO');
    expect(secundaria?.etiquetaCuenta).toBe('secundaria');
    const valorant = perfilA?.cuentas[2];
    expect(valorant?.riotId).toBe('Jugadora#LAT');
    expect(valorant?.rango.valorant?.etiqueta).toBe('Platino');

    // El miembro B (sin VALORANT) solo expone su cuenta principal de LoL.
    const perfilB = perfiles.find((p) => p.discordId === DISCORD_ID_B);
    expect(perfilB?.cuentas).toHaveLength(1);
    expect(perfilB?.nombre).toContain(DISCORD_ID_B.slice(-4));
  });

  it('filtra por búsqueda (nombre de Discord o Riot ID, sin tildes)', () => {
    const d = datos();
    expect(construirListaPerfiles(d, { q: 'rafa lolen', juego: null })).toHaveLength(1);
    expect(construirListaPerfiles(d, { q: 'alter', juego: null })).toHaveLength(1);
    expect(construirListaPerfiles(d, { q: 'jugadora', juego: null })).toHaveLength(1);
    expect(construirListaPerfiles(d, { q: 'nadie', juego: null })).toHaveLength(0);
  });

  it('filtra por juego (lol incluye principales y secundarias; valorant solo con cuenta propia)', () => {
    const d = datos();
    expect(construirListaPerfiles(d, { q: '', juego: 'lol' })).toHaveLength(2);
    const soloValorant = construirListaPerfiles(d, { q: '', juego: 'valorant' });
    expect(soloValorant).toHaveLength(1);
    expect(soloValorant[0]?.discordId).toBe(DISCORD_ID_A);
  });
});

describe('construirCuentasDeMiembro', () => {
  it('un miembro solo-VALORANT expone únicamente su cuenta de VALORANT', () => {
    const soloValorant = cuentaFake({
      puuid: null,
      gameName: null,
      tagLine: null,
      valorantRiotId: 'SoloVal#LAT',
      valorantPuuid: 'pu-val-9',
      valorantEnabled: true,
    });
    const cuentas = construirCuentasDeMiembro(soloValorant, new Map(), new Map());
    expect(cuentas).toHaveLength(1);
    expect(cuentas[0]?.clave).toBe('valorant');
    expect(cuentas[0]?.riotId).toBe('SoloVal#LAT');
    expect(cuentas[0]?.rango.valorant).toBeNull();
  });

  it('juego: ambos reutiliza el Riot ID de LoL como identidad de VALORANT', () => {
    const ambos = cuentaFake({ valorantEnabled: true });
    const cuentas = construirCuentasDeMiembro(ambos, new Map(), new Map());
    const valorant = cuentas.find((c) => c.clave === 'valorant');
    expect(valorant?.riotId).toBe('Faker#KR1');
  });
});

// ── GET /api/profiles ───────────────────────────────────────────────────────

describe('GET /api/profiles', () => {
  it('devuelve 200 con el listado completo de miembros vinculados', async () => {
    const { ctx } = construirCtx();
    const { res, captura } = crearRespuesta();
    const error = await ejecutar(handleProfilesList, ctx, crearPeticion('GET', '/api/profiles'), res);
    expect(error).toBeNull();
    expect(captura.status).toBe(200);
    const perfiles = captura.body?.perfiles as Array<Record<string, unknown>>;
    expect(perfiles).toHaveLength(2);
  });

  it('aplica el filtro de juego y rechaza valores inválidos', async () => {
    const { ctx } = construirCtx();
    const { res, captura } = crearRespuesta();
    await ejecutar(handleProfilesList, ctx, crearPeticion('GET', '/api/profiles?juego=valorant'), res);
    expect((captura.body?.perfiles as unknown[])).toHaveLength(1);

    const { res: res2 } = crearRespuesta();
    const error = await ejecutar(
      handleProfilesList,
      ctx,
      crearPeticion('GET', '/api/profiles?juego=wow'),
      res2,
    );
    expect(error?.status).toBe(400);
    expect(error?.code).toBe('juego_invalido');
  });

  it('filtra por búsqueda q (nombre de Discord o Riot ID)', async () => {
    const { ctx } = construirCtx();
    const { res, captura } = crearRespuesta();
    await ejecutar(handleProfilesList, ctx, crearPeticion('GET', '/api/profiles?q=Alter'), res);
    const perfiles = captura.body?.perfiles as Array<Record<string, unknown>>;
    expect(perfiles).toHaveLength(1);
    expect(perfiles[0]?.discordId).toBe(DISCORD_ID_A);
  });
});

// ── GET /api/profiles/:discordId ────────────────────────────────────────────

describe('GET /api/profiles/:discordId', () => {
  it('devuelve el perfil completo con todas sus cuentas y sus Top 3', async () => {
    const { ctx } = construirCtx();
    const { res, captura } = crearRespuesta();
    const error = await ejecutar(
      handleProfilesDetail,
      ctx,
      crearPeticion('GET', `/api/profiles/${DISCORD_ID_A}`),
      res,
      DISCORD_ID_A,
    );
    expect(error).toBeNull();
    expect(captura.status).toBe(200);

    const body = captura.body as {
      discordId: string;
      cuentaSeleccionada: string;
      cuentas: Array<{
        clave: string;
        top3: { tipo: string; campeones?: Array<Record<string, unknown>>; agentes?: Array<Record<string, unknown>> } | null;
        historial: unknown;
      }>;
    };
    expect(body.discordId).toBe(DISCORD_ID_A);
    expect(body.cuentaSeleccionada).toBe('lol-principal');
    expect(body.cuentas.map((c) => c.clave)).toEqual(['lol-principal', 'lol-secundaria', 'valorant']);

    // Top 3 de campeones con nombre e imagen oficial de Data Dragon.
    const lol = body.cuentas[0];
    expect(lol?.top3?.tipo).toBe('campeones');
    const campeones = lol?.top3?.campeones ?? [];
    expect(campeones).toHaveLength(3);
    expect(campeones[0]?.nombre).toBe('Yone');
    expect(campeones[0]?.imageUrl).toContain('ddragon.leagueoflegends.com');

    // Top 3 de agentes con retratos de valorant-api.com.
    const valorant = body.cuentas.find((c) => c.clave === 'valorant');
    expect(valorant?.top3?.tipo).toBe('agentes');
    const agentes = valorant?.top3?.agentes ?? [];
    expect(agentes).toHaveLength(3);
    expect(agentes[0]).toMatchObject({ nombre: 'Jett', partidas: 12 });

    // El historial solo viaja en la cuenta seleccionada (lol-principal).
    expect(lol?.historial).not.toBeNull();
    expect(body.cuentas[1]?.historial).toBeNull();
    expect(valorant?.historial).toBeNull();
  });

  it('pagina el historial de partidas guardadas en Neon', async () => {
    const { ctx, bd } = construirCtx();
    // 12 partidas de LoL de la cuenta principal.
    bd.partidasLol.set(
      'pu-lol-1',
      Array.from({ length: 12 }, (_, indice) => ({
        matchId: `LOL_${indice}`,
        puuid: 'pu-lol-1',
        discordId: DISCORD_ID_A,
        queueId: 420,
        championId: 157,
        win: indice % 2 === 0,
        playedAt: 1_700_000_000_000 - indice * 3_600_000,
        status: 'sent',
        payloadJson: null,
        createdAt: '2026-12-30T00:00:00.000Z',
        sentAt: null,
        attempts: 0,
        lastError: null,
      })),
    );

    const { res, captura } = crearRespuesta();
    await ejecutar(
      handleProfilesDetail,
      ctx,
      crearPeticion('GET', `/api/profiles/${DISCORD_ID_A}?cuenta=lol-principal&pagina=2&limite=5`),
      res,
      DISCORD_ID_A,
    );
    const body = captura.body as {
      cuentas: Array<{ clave: string; historial: { partidas: unknown[]; total: number; pagina: number; totalPaginas: number } | null }>;
    };
    const historial = body.cuentas[0]?.historial;
    expect(historial?.total).toBe(12);
    expect(historial?.pagina).toBe(2);
    expect(historial?.totalPaginas).toBe(3);
    expect(historial?.partidas).toHaveLength(5);
  });

  it('cachea el Top 3 de maestría: la segunda petición NO vuelve a llamar a Riot', async () => {
    const { ctx, llamadasRiot } = construirCtx();

    // Primera petición: consulta las maestrías de las cuentas LoL (2 accounts de A + 1 de B no se consulta aquí).
    await ejecutar(
      handleProfilesDetail,
      ctx,
      crearPeticion('GET', `/api/profiles/${DISCORD_ID_A}`),
      crearRespuesta().res,
      DISCORD_ID_A,
    );
    const llamadasTrasPrimera = llamadasRiot.filter((path) => path.includes('champion-masteries')).length;
    expect(llamadasTrasPrimera).toBeGreaterThan(0);

    // Segunda petición del MISMO perfil: todo sale de la caché (memoria + api_cache).
    await ejecutar(
      handleProfilesDetail,
      ctx,
      crearPeticion('GET', `/api/profiles/${DISCORD_ID_A}`),
      crearRespuesta().res,
      DISCORD_ID_A,
    );
    const llamadasTrasSegunda = llamadasRiot.filter((path) => path.includes('champion-masteries')).length;
    expect(llamadasTrasSegunda).toBe(llamadasTrasPrimera);
  });

  it('valida el id del miembro y la cuenta seleccionada', async () => {
    const { ctx } = construirCtx();

    const { res: res1 } = crearRespuesta();
    const errorId = await ejecutar(
      handleProfilesDetail,
      ctx,
      crearPeticion('GET', '/api/profiles/no-es-un-id'),
      res1,
      'no-es-un-id',
    );
    expect(errorId?.status).toBe(400);
    expect(errorId?.code).toBe('discord_id_invalido');

    const { res: res2 } = crearRespuesta();
    const error404 = await ejecutar(
      handleProfilesDetail,
      ctx,
      crearPeticion('GET', '/api/profiles/99999999999999999'),
      res2,
      '99999999999999999',
    );
    expect(error404?.status).toBe(404);
    expect(error404?.code).toBe('perfil_no_encontrado');

    const { res: res3 } = crearRespuesta();
    const errorCuenta = await ejecutar(
      handleProfilesDetail,
      ctx,
      crearPeticion('GET', `/api/profiles/${DISCORD_ID_A}?cuenta=no-existe`),
      res3,
      DISCORD_ID_A,
    );
    expect(errorCuenta?.status).toBe(400);
    expect(errorCuenta?.code).toBe('cuenta_invalida');
  });
});

// ── POST /api/profiles/bio ──────────────────────────────────────────────────

describe('POST /api/profiles/bio', () => {
  it('requiere sesión válida (401 sin token)', async () => {
    const { ctx } = construirCtx();
    const { res } = crearRespuesta();
    const error = await ejecutar(
      handleProfileBioUpdate,
      ctx,
      crearPeticion('POST', '/api/profiles/bio', { bio: 'hola' }),
      res,
    );
    expect(error?.status).toBe(401);
  });

  it('exige tener una cuenta vinculada (404 sin_vinculo)', async () => {
    const { ctx } = construirCtx();
    const { res } = crearRespuesta();
    const req = crearPeticion(
      'POST',
      '/api/profiles/bio',
      { bio: 'hola' },
      { authorization: `Bearer ${tokenSesion('11111111111111111')}` },
    );
    const error = await ejecutar(handleProfileBioUpdate, ctx, req, res);
    expect(error?.status).toBe(404);
    expect(error?.code).toBe('sin_vinculo');
  });

  it('sanea el texto y guarda la descripción del propio usuario', async () => {
    const { ctx, bd } = construirCtx();
    const { res, captura } = crearRespuesta();
    const req = crearPeticion(
      'POST',
      '/api/profiles/bio',
      { bio: '  Mid <@123456789012345678> de https://mal.com  **oro**  ' },
      { authorization: `Bearer ${tokenSesion(DISCORD_ID_A)}` },
    );
    const error = await ejecutar(handleProfileBioUpdate, ctx, req, res);
    expect(error).toBeNull();
    expect(captura.status).toBe(200);
    expect(captura.body).toEqual({ ok: true, bio: 'Mid de oro' });
    expect(bd.biosGuardadas).toEqual([{ discordId: DISCORD_ID_A, bio: 'Mid de oro' }]);
    expect(bd.filas.get(DISCORD_ID_A)?.profileBio).toBe('Mid de oro');
  });

  it('bio null deja el perfil sin descripción', async () => {
    const { ctx, bd } = construirCtx();
    const { res, captura } = crearRespuesta();
    const req = crearPeticion(
      'POST',
      '/api/profiles/bio',
      { bio: null },
      { authorization: `Bearer ${tokenSesion(DISCORD_ID_A)}` },
    );
    await ejecutar(handleProfileBioUpdate, ctx, req, res);
    expect(captura.body).toEqual({ ok: true, bio: null });
    expect(bd.filas.get(DISCORD_ID_A)?.profileBio).toBeNull();
  });

  it('rechaza bodies inválidos (campo bio ausente o con tipo incorrecto)', async () => {
    const { ctx } = construirCtx();
    const cabeceras = { authorization: `Bearer ${tokenSesion(DISCORD_ID_A)}` };

    const { res: res1 } = crearRespuesta();
    const error1 = await ejecutar(
      handleProfileBioUpdate,
      ctx,
      crearPeticion('POST', '/api/profiles/bio', {}, cabeceras),
      res1,
    );
    expect(error1?.status).toBe(400);
    expect(error1?.code).toBe('bio_invalida');

    const { res: res2 } = crearRespuesta();
    const error2 = await ejecutar(
      handleProfileBioUpdate,
      ctx,
      crearPeticion('POST', '/api/profiles/bio', { bio: 42 }, cabeceras),
      res2,
    );
    expect(error2?.status).toBe(400);
    expect(error2?.code).toBe('bio_invalida');
  });
});

// ── Montaje de rutas en el servidor ─────────────────────────────────────────

describe('montaje de rutas de perfiles', () => {
  it('registra el listado, la bio y el detalle por prefijo', () => {
    const rutas = construirRutas();
    expect(rutas.some((ruta) => ruta.method === 'GET' && ruta.path === '/api/profiles')).toBe(true);
    expect(rutas.some((ruta) => ruta.method === 'POST' && ruta.path === '/api/profiles/bio')).toBe(
      true,
    );
    const detalle = rutas.find(
      (ruta) => ruta.method === 'GET' && ruta.path === '/api/profiles/' && ruta.prefijo === true,
    );
    expect(detalle).toBeDefined();
  });

  it('las rutas exactas van ANTES que la de prefijo (no son capturadas por el detalle)', () => {
    const rutas = construirRutas();
    const indiceListado = rutas.findIndex(
      (ruta) => ruta.method === 'GET' && ruta.path === '/api/profiles',
    );
    const indiceBio = rutas.findIndex(
      (ruta) => ruta.method === 'POST' && ruta.path === '/api/profiles/bio',
    );
    const indicePrefijo = rutas.findIndex(
      (ruta) => ruta.method === 'GET' && ruta.path === '/api/profiles/' && ruta.prefijo === true,
    );
    expect(indiceListado).toBeGreaterThanOrEqual(0);
    expect(indiceBio).toBeGreaterThanOrEqual(0);
    expect(indicePrefijo).toBeGreaterThan(indiceListado);
    expect(indicePrefijo).toBeGreaterThan(indiceBio);
  });
});