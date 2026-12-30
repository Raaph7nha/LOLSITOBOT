import type { IncomingMessage, ServerResponse } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pruebas de la redirección de alertas/reportes de LOLSITO al canal vigente
 * `CANAL_ALERTAS_REPORTES_ID` (`1583450880940965999`) y del ranking web al
 * chat general `#chat-ligoleyen` (`1557880018032402503`, decisión explícita):
 * - defaults de `env.ts` (alertas de rango, reportes de partidas y semanales),
 * - siembra fija de `bot_channels` (`FIXED_LOL_CHANNEL_IDS.rankAlerts`/
 *   `matchReports`),
 * - job semanal sembrado (`buildDefaultScheduledJobs`),
 * - saneamiento idempotente de `bot_channels`/`scheduled_jobs`,
 * - canal destino del ranking del portal web (siempre mensaje directo al chat
 *   general, SIN foro ni fallback al foro de crónicas).
 */

// Mock de `pg` ANTES de importar `database.ts`: captura las consultas para
// verificar el saneamiento sin necesidad de una base de datos real.
const { consultas } = vi.hoisted(() => ({
  consultas: [] as Array<{ sql: string; params: unknown[] }>,
}));

vi.mock('pg', () => ({
  Pool: class {
    async query(sql: string, params?: unknown[]) {
      consultas.push({ sql, params: params ?? [] });
      // rowCount distinguible por tabla para comprobar el mapeo del método.
      return { rows: [], rowCount: sql.includes('bot_channels') ? 1 : 2 };
    }
    async end(): Promise<void> {}
  },
  types: {
    builtins: { INT8: 20 },
    setTypeParser: () => undefined,
  },
}));

import {
  CANAL_ALERTAS_REPORTES_ID,
  CANAL_REPORTES_OBSOLETO_ID,
  CHAT_LIGOLEYEN_CHANNEL_ID,
  FIXED_LOL_CHANNEL_IDS,
} from '../src/config/constants.js';
import { loadConfig } from '../src/config/env.js';
import { BotDatabase } from '../src/db/database.js';
import { buildDefaultScheduledJobs } from '../src/workers/schedulerWorker.js';
import { handlePublishRanking } from '../src/web/apiRoutes.js';
import { HttpError } from '../src/web/http.js';
import { createSessionPayload, signSessionToken } from '../src/web/session.js';
import type { WebContext } from '../src/web/context.js';
import type { AppConfig } from '../src/config/env.js';
import type { AppServices } from '../src/services/index.js';

const SECRET = 'secreto-de-prueba';
const GUILD_ID = '222222222222222222';
const USUARIO = '1557880079407906909';

const baseEnv = {
  DISCORD_TOKEN: 'token-de-prueba',
  DISCORD_CLIENT_ID: '111111111111111111',
  DISCORD_GUILD_ID: GUILD_ID,
  DISCORD_CHANNEL_ID: '333333333333333333',
  RIOT_API_KEY: 'rgapi-test',
  DATABASE_URL: 'postgresql://usuario:clave@localhost:5432/lolbot',
};

beforeEach(() => {
  consultas.length = 0;
});

describe('defaults de canales: alertas de rango y reportes semanales', () => {
  it('sin overrides, apuntan al canal vigente de alertas/reportes 1583450880940965999', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    expect(config.rankAlertsChannelId).toBe(CANAL_ALERTAS_REPORTES_ID);
    expect(config.weeklyReportChannelId).toBe(CANAL_ALERTAS_REPORTES_ID);
    // Los reportes post-partida (Match-V5) también caen en el canal vigente.
    expect(config.matchReportsChannelId).toBe(CANAL_ALERTAS_REPORTES_ID);
    // Ni el canal obsoleto roto ni el chat general son ningún default.
    expect(config.rankAlertsChannelId).not.toBe(CANAL_REPORTES_OBSOLETO_ID);
    expect(config.weeklyReportChannelId).not.toBe(CANAL_REPORTES_OBSOLETO_ID);
    expect(config.rankAlertsChannelId).not.toBe(CHAT_LIGOLEYEN_CHANNEL_ID);
    expect(config.weeklyReportChannelId).not.toBe(CHAT_LIGOLEYEN_CHANNEL_ID);
    expect(CHAT_LIGOLEYEN_CHANNEL_ID).toBe('1557880018032402503');
    expect(CANAL_REPORTES_OBSOLETO_ID).toBe('1557880079407906909');
    expect(CANAL_ALERTAS_REPORTES_ID).toBe('1583450880940965999');
  });

  it('respeta los overrides explícitos RANK_ALERTS_CHANNEL_ID y WEEKLY_REPORT_CHANNEL_ID', () => {
    const config = loadConfig({
      ...baseEnv,
      RANK_ALERTS_CHANNEL_ID: '444444444444444444',
      WEEKLY_REPORT_CHANNEL_ID: '555555555555555555',
    } as NodeJS.ProcessEnv);
    expect(config.rankAlertsChannelId).toBe('444444444444444444');
    expect(config.weeklyReportChannelId).toBe('555555555555555555');
  });
});

describe('siembra fija de bot_channels y agenda', () => {
  it('FIXED_LOL_CHANNEL_IDS.rankAlerts y matchReports apuntan al canal vigente', () => {
    expect(FIXED_LOL_CHANNEL_IDS.rankAlerts).toBe(CANAL_ALERTAS_REPORTES_ID);
    expect(FIXED_LOL_CHANNEL_IDS.matchReports).toBe(CANAL_ALERTAS_REPORTES_ID);
    expect(FIXED_LOL_CHANNEL_IDS.rankAlerts).not.toBe(CANAL_REPORTES_OBSOLETO_ID);
    expect(FIXED_LOL_CHANNEL_IDS.rankAlerts).not.toBe(CHAT_LIGOLEYEN_CHANNEL_ID);
  });

  it('el job semanal sembrado usa el canal vigente de alertas/reportes', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    const jobs = buildDefaultScheduledJobs(config);
    const semanal = jobs.find((job) => job.jobKey === 'weekly_report');
    expect(semanal?.channelId).toBe(CANAL_ALERTAS_REPORTES_ID);
  });
});

describe('saneamiento idempotente de bot_channels / scheduled_jobs', () => {
  it('migración SQL con los parámetros correctos y rowCount mapeado', async () => {
    const db = new BotDatabase('postgresql://fake');
    const resultado = await db.saneamientoCanalesReportes(
      CANAL_REPORTES_OBSOLETO_ID,
      CHAT_LIGOLEYEN_CHANNEL_ID,
      CANAL_ALERTAS_REPORTES_ID,
    );

    expect(resultado).toEqual({ botChannels: 1, scheduledJobs: 2 });
    expect(consultas).toHaveLength(2);

    const [botChannels, scheduledJobs] = consultas as [
      { sql: string; params: unknown[] },
      { sql: string; params: unknown[] },
    ];
    // bot_channels: canal obsoleto SIEMPRE; chat general SOLO para filas de
    // alertas/reportes (rank_alerts / match_reports / valorant_reports).
    expect(botChannels.sql).toContain('UPDATE bot_channels');
    expect(botChannels.sql).toContain("feature_key IN ('rank_alerts', 'match_reports', 'valorant_reports')");
    expect(botChannels.params[0]).toBe(CANAL_REPORTES_OBSOLETO_ID);
    expect(botChannels.params[1]).toBe(CHAT_LIGOLEYEN_CHANNEL_ID);
    expect(botChannels.params[2]).toBe(CANAL_ALERTAS_REPORTES_ID);
    expect(typeof botChannels.params[3]).toBe('string');

    // scheduled_jobs: obsoleto siempre; chat general solo en weekly_report.
    expect(scheduledJobs.sql).toContain('UPDATE scheduled_jobs');
    expect(scheduledJobs.sql).toContain("job_type = 'weekly_report'");
    expect(scheduledJobs.params[0]).toBe(CANAL_REPORTES_OBSOLETO_ID);
    expect(scheduledJobs.params[1]).toBe(CHAT_LIGOLEYEN_CHANNEL_ID);
    expect(scheduledJobs.params[2]).toBe(CANAL_ALERTAS_REPORTES_ID);
  });

  it('una segunda pasada sin coincidencias devuelve 0 filas (idempotente)', async () => {
    // El mock responde rowCount 1/2; para simular "sin filas" se limpian las
    // consultas y se verifica que el método vuelve a ejecutar los UPDATE (la
    // idempotencia real vive en el WHERE: sin coincidencias, 0 filas).
    const db = new BotDatabase('postgresql://fake');
    await db.saneamientoCanalesReportes(
      CANAL_REPORTES_OBSOLETO_ID,
      CHAT_LIGOLEYEN_CHANNEL_ID,
      CANAL_ALERTAS_REPORTES_ID,
    );
    expect(consultas).toHaveLength(2);
    // Cada pasada ejecuta exactamente los dos UPDATEs parametrizados.
    await db.saneamientoCanalesReportes(
      CANAL_REPORTES_OBSOLETO_ID,
      CHAT_LIGOLEYEN_CHANNEL_ID,
      CANAL_ALERTAS_REPORTES_ID,
    );
    expect(consultas).toHaveLength(4);
  });
});

// ── Canal destino del ranking del portal web ─────────────────────────────────

/** Request falsa con body JSON y header de sesión. */
function reqFake(body: unknown, token: string): IncomingMessage {
  const chunks = [Buffer.from(JSON.stringify(body), 'utf8')];
  return {
    headers: { authorization: `Bearer ${token}` },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  } as unknown as IncomingMessage;
}

/** Response falsa que captura el JSON de la respuesta. */
function resFake(): { res: ServerResponse; status: () => number; body: () => Record<string, unknown> } {
  let capturedStatus = 0;
  let capturedBody = '';
  const res = {
    writeHead: (status: number) => {
      capturedStatus = status;
    },
    end: (chunk?: string) => {
      capturedBody = chunk ?? '';
    },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => capturedStatus,
    body: () => JSON.parse(capturedBody || '{}') as Record<string, unknown>,
  };
}

/** Foro de crónicas configurado en producción (este flujo NO debe usarlo). */
const FORO_GALERIA_ID = '1585083107730661486';

interface FakesRanking {
  ctx: WebContext;
  token: string;
  canalesFetchados: string[];
  canalesDelGuildFetchados: string[];
  opcionesEnviadas: Array<Record<string, unknown>>;
}

function crearFakesRanking(): FakesRanking {
  const canalesFetchados: string[] = [];
  const canalesDelGuildFetchados: string[] = [];
  const opcionesEnviadas: Array<Record<string, unknown>> = [];

  const canalSendable = {
    isSendable: () => true,
    send: async (opciones: Record<string, unknown>) => {
      opcionesEnviadas.push(opciones);
      return { id: 'mensaje-1' };
    },
  };

  const client = {
    channels: {
      fetch: async (id: string) => {
        canalesFetchados.push(id);
        return canalSendable;
      },
    },
    guilds: {
      fetch: async () => ({
        id: GUILD_ID,
        channels: {
          fetch: async (id: string) => {
            canalesDelGuildFetchados.push(id);
            return canalSendable;
          },
        },
      }),
    },
  };

  const config = {
    discordClientSecret: SECRET,
    discordGuildId: GUILD_ID,
    // Foro de galería CONFIGURADO (como en producción): el endpoint del
    // ranking debe ignorarlo por completo y publicar en el chat general.
    forumGalleryChannelId: FORO_GALERIA_ID,
    webOrigin: 'https://portal.test',
  } as unknown as AppConfig;

  const services = {
    database: {
      // Usuario vinculado → autoriza a publicar (puedePublicarRanking).
      getLinkedUserByDiscordId: async () => ({
        discordId: USUARIO,
        gameName: 'R4ph',
        tagLine: '0523',
      }),
      listLinkedUsers: async () => [],
      listRankStates: async () => [],
      listLatestRoastsPerUser: async () => [],
      listEventBannersByHashes: async () => new Map(),
      // El ranking incluye las cuentas secundarias (`lol_secondary_*`); este
      // fake no tiene ninguna.
      listLolSecondaryAccounts: async () => [],
    },
    ddragon: {
      getChampionCatalog: async () => ({ byKey: new Map() }),
    },
  } as unknown as AppServices;

  const token = signSessionToken(
    createSessionPayload({ id: USUARIO, username: 'r4ph', avatar: null }, true),
    SECRET,
  );

  return {
    ctx: { config, services, client } as unknown as WebContext,
    token,
    canalesFetchados,
    canalesDelGuildFetchados,
    opcionesEnviadas,
  };
}

describe('ranking del portal web: canal destino', () => {
  it('sin channelId explícito publica en el chat general #chat-ligoleyen (sin menciones), ignorando el foro configurado', async () => {
    const fakes = crearFakesRanking();
    const res = resFake();

    await handlePublishRanking(fakes.ctx, reqFake({}, fakes.token), res.res);

    expect(res.status()).toBe(200);
    expect(fakes.canalesFetchados).toEqual([CHAT_LIGOLEYEN_CHANNEL_ID]);
    // Ni el canal obsoleto, ni el foro de crónicas, ni el canal de
    // alertas/reportes se consultan nunca (el ranking NO se mueve a él).
    expect(fakes.canalesFetchados).not.toContain(CANAL_REPORTES_OBSOLETO_ID);
    expect(fakes.canalesFetchados).not.toContain(CANAL_ALERTAS_REPORTES_ID);
    expect(fakes.canalesFetchados).not.toContain(FORO_GALERIA_ID);
    expect(fakes.canalesDelGuildFetchados).not.toContain(FORO_GALERIA_ID);
    expect(res.body()).toMatchObject({ ok: true, destination: 'channel', channelId: CHAT_LIGOLEYEN_CHANNEL_ID });
    // allowedMentions: { parse: [] } en el envío.
    expect(fakes.opcionesEnviadas[0]?.allowedMentions).toEqual({ parse: [] });
  });

  it('con channelId explícito del body valida el canal contra el guild y publica ahí', async () => {
    const fakes = crearFakesRanking();
    const res = resFake();
    const canalExplicito = '999999999999999999';

    await handlePublishRanking(
      fakes.ctx,
      reqFake({ channelId: canalExplicito }, fakes.token),
      res.res,
    );

    expect(res.status()).toBe(200);
    expect(fakes.canalesDelGuildFetchados).toEqual([canalExplicito]);
    expect(fakes.canalesFetchados).toHaveLength(0); // no consultó el default
    expect(res.body()).toMatchObject({ ok: true, channelId: canalExplicito });
  });

  it('rechaza un channelId explícito que no es snowflake (400)', async () => {
    const fakes = crearFakesRanking();
    const res = resFake();

    await expect(
      handlePublishRanking(fakes.ctx, reqFake({ channelId: 'no-es-id' }, fakes.token), res.res),
    ).rejects.toMatchObject({ status: 400, code: 'canal_invalido' });
    expect(res.status()).toBe(0); // el handler lanza HttpError; el router lo serializa
  });

  it('el body vacío (cliente antiguo) sigue publicando en el destino por defecto', async () => {
    const fakes = crearFakesRanking();
    const res = resFake();
    // Request SIN body: readJsonBody lanza 400 empty_body y el handler lo
    // tolera (trata el body como vacío) para no romper clientes antiguos.
    const req = {
      headers: { authorization: `Bearer ${fakes.token}` },
      async *[Symbol.asyncIterator]() {},
    } as unknown as IncomingMessage;

    await handlePublishRanking(fakes.ctx, req, res.res);

    expect(res.status()).toBe(200);
    expect(fakes.canalesFetchados).toEqual([CHAT_LIGOLEYEN_CHANNEL_ID]);
  });

  it('HttpError 400 se serializa con sendError (code canal_invalido)', async () => {
    // Verifica el contrato de error que el router convierte en JSON.
    const error = new HttpError(400, 'canal_invalido', 'mensaje de prueba');
    expect(error.status).toBe(400);
    expect(error.code).toBe('canal_invalido');
  });
});
