import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { generateRoastText } from '../src/services/geminiService.js';
import {
  dataDragonSplashUrl,
  normalizeChampionSplashKey,
  roastBannerHash,
} from '../src/services/roastImageService.js';
import { detectRoastTrigger } from '../src/services/roastService.js';
import {
  buildGeneralRoastContext,
  TRIGGER_LABELS,
} from '../src/services/roastService.js';
import { data as comentarioData } from '../src/commands/comentario.js';
import type { MatchPerformance, MatchReportRow } from '../src/types/app.js';
import type { MatchDetails, MatchParticipant } from '../src/types/riot.js';
import { logger } from '../src/utils/logger.js';

const baseEnv = {
  DISCORD_TOKEN: 'token-de-prueba',
  DISCORD_CLIENT_ID: '111111111111111111',
  DISCORD_GUILD_ID: '222222222222222222',
  DISCORD_CHANNEL_ID: '333333333333333333',
  RIOT_API_KEY: 'rgapi-test',
  DATABASE_URL: 'postgresql://usuario:clave@localhost:5432/lolbot',
};

const SELF_PUUID = 'puuid-yo';
const OTHER_LINKED_PUUID = 'puuid-otro-vinculado';

/** 03:00 hora Colombia (UTC-5 fijo) = 08:00 UTC. */
const LATE_NIGHT_MS = Date.UTC(2026, 11, 19, 8, 0, 0);
/** 14:00 hora Colombia = 19:00 UTC (día, no dispararía late_night). */
const DAYTIME_MS = Date.UTC(2026, 11, 19, 19, 0, 0);

function makeParticipant(overrides: Partial<MatchParticipant> = {}): MatchParticipant {
  return {
    puuid: SELF_PUUID,
    teamId: 100,
    championId: 157,
    win: false,
    kills: 2,
    deaths: 4,
    assists: 3,
    totalDamageDealtToChampions: 10_000,
    visionScore: 10,
    ...overrides,
  };
}

function makeMatch(participants: MatchParticipant[], gameCreation = DAYTIME_MS): MatchDetails {
  return {
    metadata: { matchId: 'match-1', participants: participants.map((p) => p.puuid) },
    info: {
      gameCreation,
      gameDuration: 1_500,
      gameId: 1,
      gameMode: 'CLASSIC',
      gameType: 'MATCHED_GAME',
      gameVersion: '14.1.1',
      queueId: 420,
      participants,
      teams: [
        { teamId: 100, win: participants[0]?.win === true },
        { teamId: 200, win: participants[0]?.win !== true },
      ],
    },
  };
}

function makePerformance(overrides: Partial<MatchPerformance> = {}): MatchPerformance {
  return {
    matchId: 'match-1',
    queueId: 420,
    championId: 157,
    win: false,
    kills: 2,
    deaths: 4,
    assists: 3,
    teamKills: 10,
    damageToChampions: 10_000,
    teamDamage: 60_000,
    visionScore: 10,
    cs: 120,
    role: 'MIDDLE',
    gameDurationSeconds: 1_500,
    gameCreation: DAYTIME_MS,
    gameVersion: '14.1.1',
    ...overrides,
  };
}

function makeHistoryRow(overrides: Partial<MatchReportRow> = {}): MatchReportRow {
  return {
    matchId: 'other',
    puuid: SELF_PUUID,
    discordId: 'discord-yo',
    queueId: 420,
    championId: 157,
    win: false,
    playedAt: DAYTIME_MS,
    status: 'sent',
    payloadJson: null,
    createdAt: new Date().toISOString(),
    sentAt: null,
    attempts: 0,
    lastError: null,
    ...overrides,
  };
}

describe('roastImageService: normalización de splash y clave de caché', () => {
  it('mapea los nombres especiales exigidos por el pipeline', () => {
    expect(normalizeChampionSplashKey('Wukong')).toBe('MonkeyKing');
    expect(normalizeChampionSplashKey('Renata Glasc')).toBe('Renata');
    expect(normalizeChampionSplashKey("Kai'Sa")).toBe('Kaisa');
    expect(normalizeChampionSplashKey('Lee Sin')).toBe('LeeSin');
  });

  it('construye la URL del splash de Data Dragon y la hash de caché', () => {
    expect(dataDragonSplashUrl('MonkeyKing')).toBe(
      'https://ddragon.leagueoflegends.com/cdn/img/champion/splash/MonkeyKing_0.jpg',
    );
    expect(roastBannerHash('Yasuo', 'carry_mvp')).toBe('roast:yasuo:carry_mvp');
  });
});

describe('detectRoastTrigger: situaciones reales de Riot API', () => {
  it('carry_mvp: victoria con KDA >= 5 y 10+ kills', () => {
    const performance = makePerformance({ win: true, kills: 12, deaths: 2, assists: 6 });
    const match = makeMatch([makeParticipant({ win: true })]);
    const trigger = detectRoastTrigger({
      discordId: 'discord-yo',
      puuid: SELF_PUUID,
      performance,
      match,
      linkedPuuids: new Set([SELF_PUUID]),
      history: [],
      championName: 'Yasuo',
    });
    expect(trigger?.triggerType).toBe('carry_mvp');
    expect(trigger?.win).toBe(true);
  });

  it('carry_mvp: victoria con el mayor daño del equipo', () => {
    const performance = makePerformance({
      win: true,
      kills: 5,
      deaths: 3,
      assists: 4,
      damageToChampions: 30_000,
      teamDamage: 50_000,
    });
    const match = makeMatch([
      makeParticipant({ win: true, totalDamageDealtToChampions: 30_000 }),
      makeParticipant({ puuid: 'ally', teamId: 100, win: true, totalDamageDealtToChampions: 12_000 }),
    ]);
    const trigger = detectRoastTrigger({
      discordId: 'discord-yo',
      puuid: SELF_PUUID,
      performance,
      match,
      linkedPuuids: new Set([SELF_PUUID]),
      history: [],
      championName: 'Jinx',
    });
    expect(trigger?.triggerType).toBe('carry_mvp');
  });

  it('rough_game: derrota con 10+ muertes', () => {
    const performance = makePerformance({ win: false, kills: 3, deaths: 11, assists: 2 });
    const trigger = detectRoastTrigger({
      discordId: 'discord-yo',
      puuid: SELF_PUUID,
      performance,
      match: makeMatch([makeParticipant({ deaths: 11 })]),
      linkedPuuids: new Set([SELF_PUUID]),
      history: [],
      championName: 'Veigar',
    });
    expect(trigger?.triggerType).toBe('rough_game');
  });

  it('lose_streak: 3 derrotas seguidas', () => {
    const performance = makePerformance({ win: false, kills: 4, deaths: 5, assists: 1 });
    const history = [
      makeHistoryRow({ matchId: 'match-1', win: false }),
      makeHistoryRow({ matchId: 'prev-2', win: false }),
      makeHistoryRow({ matchId: 'prev-3', win: false }),
    ];
    const trigger = detectRoastTrigger({
      discordId: 'discord-yo',
      puuid: SELF_PUUID,
      performance,
      match: makeMatch([makeParticipant()]),
      linkedPuuids: new Set([SELF_PUUID]),
      history,
      championName: 'Ahri',
    });
    expect(trigger?.triggerType).toBe('lose_streak');
  });

  it('late_night: partida iniciada entre 02:00 y 05:00 (America/Bogota)', () => {
    const performance = makePerformance({
      win: true,
      kills: 3,
      deaths: 5,
      assists: 4,
      damageToChampions: 8_000,
      teamDamage: 60_000,
      gameCreation: LATE_NIGHT_MS,
    });
    const trigger = detectRoastTrigger({
      discordId: 'discord-yo',
      puuid: SELF_PUUID,
      performance,
      match: makeMatch([makeParticipant({ win: true })], LATE_NIGHT_MS),
      linkedPuuids: new Set([SELF_PUUID]),
      history: [makeHistoryRow({ matchId: 'match-1', win: true })],
      championName: 'Ekko',
    });
    expect(trigger?.triggerType).toBe('late_night');
  });

  it('solo_grind: 2+ partidas SoloQ seguidas sin otro miembro vinculado', () => {
    const performance = makePerformance({
      win: true,
      kills: 4,
      deaths: 5,
      assists: 3,
      damageToChampions: 8_000,
      teamDamage: 60_000,
    });
    const match = makeMatch([
      makeParticipant({ win: true }),
      makeParticipant({ puuid: 'rival-1', teamId: 200, win: true }),
    ]);
    const history = [
      makeHistoryRow({ matchId: 'match-1', win: true }),
      makeHistoryRow({ matchId: 'prev-solo', win: false }),
    ];
    const trigger = detectRoastTrigger({
      discordId: 'discord-yo',
      puuid: SELF_PUUID,
      performance,
      match,
      linkedPuuids: new Set([SELF_PUUID, OTHER_LINKED_PUUID]),
      history,
      championName: 'Zed',
    });
    expect(trigger?.triggerType).toBe('solo_grind');
  });

  it('no dispara si hay otro miembro vinculado en la partida', () => {
    const performance = makePerformance({
      win: true,
      kills: 4,
      deaths: 5,
      assists: 3,
      damageToChampions: 8_000,
      teamDamage: 60_000,
    });
    const match = makeMatch([
      makeParticipant({ win: true }),
      makeParticipant({ puuid: OTHER_LINKED_PUUID, teamId: 100, win: true }),
    ]);
    const trigger = detectRoastTrigger({
      discordId: 'discord-yo',
      puuid: SELF_PUUID,
      performance,
      match,
      linkedPuuids: new Set([SELF_PUUID, OTHER_LINKED_PUUID]),
      history: [makeHistoryRow({ matchId: 'match-1', win: true })],
      championName: 'Thresh',
    });
    expect(trigger).toBeNull();
  });
});

describe('generateRoastText (Google AI Studio)', () => {
  const fetchMock = vi.fn();

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sin GEMINI_API_KEY no llama a la red y devuelve null', async () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    await expect(
      generateRoastText(config, {
        discordId: '123',
        championName: 'Yasuo',
        triggerType: 'carry_mvp',
        facts: 'KDA 9',
      }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('usa gemini-3.5-flash-lite por defecto y ante 404 reintenta con gemini-3-flash-preview', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(
        jsonResponse({
          candidates: [{ content: { parts: [{ text: '<@123> ¡Ese Yasuo carryea como si debiera LP!' }] } }],
        }),
      );

    const config = loadConfig({
      ...baseEnv,
      GEMINI_API_KEY: 'aiza-test-key',
    } as NodeJS.ProcessEnv);
    const text = await generateRoastText(config, {
      discordId: '123',
      championName: 'Yasuo',
      triggerType: 'carry_mvp',
      facts: 'KDA 9',
    });

    expect(text).toBe('<@123> ¡Ese Yasuo carryea como si debiera LP!');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = String(fetchMock.mock.calls[0]?.[0] ?? '');
    const secondUrl = String(fetchMock.mock.calls[1]?.[0] ?? '');
    expect(firstUrl).toContain('gemini-3.5-flash-lite:generateContent');
    expect(secondUrl).toContain('gemini-3-flash-preview:generateContent');
  });

  it('añade la mención <@discordId> si el modelo no la incluye y limita a < 240 caracteres', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        candidates: [{ content: { parts: [{ text: `"${'x'.repeat(400)}"` }] } }],
      }),
    );
    const config = loadConfig({
      ...baseEnv,
      GEMINI_API_KEY: 'aiza-test-key',
    } as NodeJS.ProcessEnv);
    const text = await generateRoastText(config, {
      discordId: '456',
      championName: 'Lux',
      triggerType: 'lose_streak',
      facts: '3 derrotas',
    });
    expect(text).not.toBeNull();
    expect(text?.startsWith('<@456>')).toBe(true);
    expect((text?.length ?? 0)).toBeLessThan(240);
  });

  it('con 403 (cuota) devuelve null sin lanzar', async () => {
    fetchMock.mockResolvedValue(new Response('quota', { status: 403 }));
    const config = loadConfig({
      ...baseEnv,
      GEMINI_API_KEY: 'aiza-test-key',
    } as NodeJS.ProcessEnv);
    await expect(
      generateRoastText(config, {
        discordId: '123',
        championName: 'Yasuo',
        triggerType: 'carry_mvp',
        facts: 'KDA 9',
      }),
    ).resolves.toBeNull();
  });
});

describe('/comentario: contexto general y definición del comando', () => {
  it('buildGeneralRoastContext arma un contexto general de la última partida', () => {
    const performance = makePerformance({
      win: true,
      kills: 7,
      deaths: 4,
      assists: 9,
      damageToChampions: 21_000,
      teamDamage: 60_000,
      cs: 187,
    });
    const context = buildGeneralRoastContext('discord-yo', performance, 'Yasuo');
    expect(context.triggerType).toBe('partida_reciente');
    expect(context.championName).toBe('Yasuo');
    expect(context.win).toBe(true);
    expect(context.statsLines.join(' ')).toContain('7/4/9');
    expect(context.statsLines.join(' ')).toContain('35,0%');
    expect(context.statsLines.join(' ')).toContain('187');
    expect(context.promptFacts).toContain('Yasuo');
    expect(TRIGGER_LABELS.partida_reciente).toContain('partida_reciente');
  });

  it('el slash command /comentario existe con la opción usuario opcional', () => {
    const json = comentarioData.toJSON();
    expect(json.name).toBe('comentario');
    expect(json.description).toBe(
      'Genera un comentario sarcástico con IA sobre un jugador vinculado aleatorio (o elegido)',
    );
    const usuario = json.options?.find((option) => option.name === 'usuario');
    expect(usuario).toBeDefined();
    expect(usuario?.required).toBeFalsy();
    // 6 = ApplicationCommandOptionType.User
    expect(usuario?.type).toBe(6);
  });
});
