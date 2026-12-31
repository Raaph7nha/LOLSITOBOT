import type { User } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { commands } from '../src/commands/index.js';
import { data as perfilData } from '../src/commands/perfil.js';
import { buildGameProfileEmbed } from '../src/embeds/perfilEmbed.js';
import type { DdragonService } from '../src/services/ddragonService.js';
import {
  topAgentesPorPartidas,
  type AgentePerfil,
  type BloqueLolPerfil,
  type BloqueLolSecundariaPerfil,
  type BloqueValorantPerfil,
  type GameProfileData,
} from '../src/services/profileService.js';
import type { LinkedAccount } from '../src/types/app.js';
import type { ChampionMastery, RankSnapshot } from '../src/types/riot.js';

/** Usuario de Discord de prueba (el embed solo usa nombre y avatar). */
function usuarioPrueba(): User {
  return {
    globalName: 'Rapha',
    username: 'rapha',
    displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
  } as unknown as User;
}

/** DdragonService de prueba: versión fija y catálogo vacío (sin campeones). */
const ddragonPrueba = {
  getVersion: async () => '14.1.1',
  getChampionCatalog: async () => ({ list: [], byKey: new Map(), byAlias: new Map() }),
  getProfileIconUrl: (profileIconId: number, version: string) =>
    `https://ddragon.leagueoflegends.com/cdn/${version}/img/profileicon/${profileIconId}.png`,
} as unknown as DdragonService;

/** Cuenta de prueba con los campos de `linked_users` neutros. */
function cuentaPrueba(opciones: Partial<LinkedAccount> = {}): LinkedAccount {
  return {
    discordId: '123456789012345678',
    puuid: null,
    gameName: null,
    tagLine: null,
    historyInitialized: false,
    linkedAt: new Date().toISOString(),
    linkedByDiscordId: null,
    linkDmNotifiedAt: null,
    alertMode: 'normal',
    valorantRiotId: null,
    valorantPuuid: null,
    valorantEnabled: false,
    profileBio: null,
    ...opciones,
  };
}

function snapshotRango(queueType: 'RANKED_SOLO_5x5' | 'RANKED_FLEX_SR'): RankSnapshot {
  return {
    puuid: 'pu-test',
    queueType,
    tier: 'GOLD',
    division: 'II',
    leaguePoints: 42,
    wins: 30,
    losses: 27,
  };
}

function bloqueLolPrueba(): BloqueLolPerfil {
  const mastery: ChampionMastery = {
    championId: 157,
    championLevel: 7,
    championPoints: 123_456,
  };
  return {
    riotId: 'Faker#KR1',
    summoner: { puuid: 'pu-test', profileIconId: 29, summonerLevel: 300, revisionDate: 0 },
    ranks: { solo: snapshotRango('RANKED_SOLO_5x5'), flex: snapshotRango('RANKED_FLEX_SR') },
    masteries: [mastery],
  };
}

function bloqueValorantPrueba(): BloqueValorantPerfil {
  const topAgentes: AgentePerfil[] = [
    { nombre: 'Jett', partidas: 5, iconoUrl: 'https://raw.valorant-api.com/jett.png' },
    { nombre: 'Sage', partidas: 3, iconoUrl: null },
  ];
  return {
    riotId: 'Rapha#LA1',
    rank: { etiqueta: 'Gold 2', tier: 'Gold', rankTier: 45, elo: 120 },
    topAgentes,
    agentesNoDisponibles: false,
  };
}

function bloqueLolSecundariaPrueba(): BloqueLolSecundariaPerfil {
  return {
    riotId: 'FakerSecu#KR2',
    ranks: { solo: snapshotRango('RANKED_SOLO_5x5'), flex: snapshotRango('RANKED_FLEX_SR') },
  };
}

describe('/perfil: registro del comando', () => {
  it('está en el arreglo único de slash commands (PUT guild-scoped)', () => {
    const nombres = commands.map((command) => command.data.name);
    expect(nombres).toContain('perfil');
  });

  it('expone la opción `usuario` opcional y descripción en español', () => {
    const json = perfilData.toJSON();
    expect(json.name).toBe('perfil');
    expect(json.description).toMatch(/perfil/i);
    const usuario = json.options?.find((option) => option.name === 'usuario');
    expect(usuario?.required).toBeFalsy();
  });
});

describe('topAgentesPorPartidas (conteo puro del top 3 de agentes)', () => {
  it('cuenta agentes, deduplica por matchId y ordena por cantidad (empates alfabéticos)', () => {
    const top = topAgentesPorPartidas([
      { matchId: 'm1', agent: 'Jett' },
      { matchId: 'm2', agent: 'Jett' },
      { matchId: 'm3', agent: 'Sage' },
      { matchId: 'm1', agent: 'Sage' }, // misma partida: nunca se cuenta dos veces
      { matchId: 'm4', agent: 'Omen' },
      { matchId: 'm5', agent: 'Omen' },
      { matchId: 'm6', agent: 'Breach' },
      { matchId: 'm7', agent: '' }, // ignorado
      { matchId: 'm8', agent: 'Desconocido' }, // ignorado
    ]);
    expect(top).toEqual([
      { agent: 'Jett', partidas: 2 },
      { agent: 'Omen', partidas: 2 },
      { agent: 'Breach', partidas: 1 }, // empate a 1 con Sage: gana el alfabético
    ]);
  });

  it('respeta el límite pedido', () => {
    const top = topAgentesPorPartidas(
      [
        { matchId: 'm1', agent: 'Jett' },
        { matchId: 'm2', agent: 'Sage' },
        { matchId: 'm3', agent: 'Omen' },
      ],
      1,
    );
    expect(top).toHaveLength(1);
  });

  it('devuelve lista vacía sin partidas válidas', () => {
    expect(topAgentesPorPartidas([])).toEqual([]);
    expect(topAgentesPorPartidas([{ matchId: 'm1', agent: 'Desconocido' }])).toEqual([]);
  });
});

describe('buildGameProfileEmbed (embed adaptativo a los juegos vinculados)', () => {
  it('solo-VALORANT: muestra MMR y agentes, sin bloques de LoL', async () => {
    const profile: GameProfileData = {
      account: cuentaPrueba({ valorantEnabled: true, valorantRiotId: 'Rapha#LA1' }),
      lol: null,
      lolSecundaria: null,
      valorant: bloqueValorantPrueba(),
    };
    const embed = await buildGameProfileEmbed(profile, usuarioPrueba(), ddragonPrueba);
    const json = embed.toJSON();

    expect(json.author?.name).toBe('Rapha');
    expect(json.title).toBe('🎯 VALORANT');
    expect(json.description).toContain('Rapha#LA1');
    const nombres = (json.fields ?? []).map((field) => field.name);
    expect(nombres).toContain('🎯 Rango actual (MMR)');
    expect(nombres).toContain('🕵️ Top 3 agentes más jugados');
    expect(nombres.some((name) => /Solo\/Dúo|Flex|campeones/i.test(name))).toBe(false);
    // El rango se muestra con etiqueta, RR y MMR.
    const campoRango = (json.fields ?? []).find((f) => f.name === '🎯 Rango actual (MMR)');
    expect(campoRango?.value).toContain('Gold 2');
    expect(campoRango?.value).toContain('45 RR');
    expect(campoRango?.value).toContain('120 MMR');
  });

  it('solo-LoL: muestra Solo/Dúo, Flex, winrate y top 3 campeones', async () => {
    const profile: GameProfileData = {
      account: cuentaPrueba({ puuid: 'pu-test', gameName: 'Faker', tagLine: 'KR1' }),
      lol: bloqueLolPrueba(),
      lolSecundaria: null,
      valorant: null,
    };
    const embed = await buildGameProfileEmbed(profile, usuarioPrueba(), ddragonPrueba);
    const json = embed.toJSON();

    expect(json.title).toBe('🎮 League of Legends');
    expect(json.description).toContain('Faker#KR1');
    const nombres = (json.fields ?? []).map((field) => field.name);
    expect(nombres).toContain('🛡️ Solo/Dúo');
    expect(nombres).toContain('🌈 Flex 5v5');
    expect(nombres).toContain('🏆 Top 3 campeones más jugados');
    expect(nombres.some((name) => /Rango actual|agentes/i.test(name))).toBe(false);

    const campoSolo = (json.fields ?? []).find((f) => f.name === '🛡️ Solo/Dúo');
    expect(campoSolo?.value).toContain('Oro II'); // tierLabel en español
    expect(campoSolo?.value).toContain('42 LP');
    // Winrate presente (30V/27D → 52,6 %).
    expect(campoSolo?.value).toMatch(/WR/);
    // Thumbnail dinámico: icono de perfil del invocador (Data Dragon).
    expect(json.thumbnail?.url).toContain('profileicon/29.png');
  });

  it('ambos juegos: encabezado con las dos Riot IDs y bloques de ambos', async () => {
    const profile: GameProfileData = {
      account: cuentaPrueba({
        puuid: 'pu-test',
        gameName: 'Faker',
        tagLine: 'KR1',
        valorantEnabled: true,
        valorantRiotId: 'Rapha#LA1',
      }),
      lol: bloqueLolPrueba(),
      lolSecundaria: null,
      valorant: bloqueValorantPrueba(),
    };
    const embed = await buildGameProfileEmbed(profile, usuarioPrueba(), ddragonPrueba);
    const json = embed.toJSON();

    expect(json.title).toBe('🎮🎯 League of Legends + VALORANT');
    expect(json.description).toContain('Faker#KR1');
    expect(json.description).toContain('Rapha#LA1');
    const nombres = (json.fields ?? []).map((field) => field.name);
    expect(nombres).toContain('🛡️ Solo/Dúo');
    expect(nombres).toContain('🎯 Rango actual (MMR)');
    expect(nombres).toContain('🏆 Top 3 campeones más jugados');
    expect(nombres).toContain('🕵️ Top 3 agentes más jugados');
    // Footer con ambas fuentes.
    expect(json.footer?.text).toContain('Riot API');
    expect(json.footer?.text).toContain('HenrikDev');
  });

  it('LoL Principal + Secundaria: muestra ambas Riot IDs y el rango de la secundaria', async () => {
    const profile: GameProfileData = {
      account: cuentaPrueba({
        puuid: 'pu-test',
        gameName: 'Faker',
        tagLine: 'KR1',
        lolSecondaryPuuid: 'pu-secu',
        lolSecondaryGameName: 'FakerSecu',
        lolSecondaryTagLine: 'KR2',
      }),
      lol: bloqueLolPrueba(),
      lolSecundaria: bloqueLolSecundariaPrueba(),
      valorant: null,
    };
    const embed = await buildGameProfileEmbed(profile, usuarioPrueba(), ddragonPrueba);
    const json = embed.toJSON();

    // Encabezado con las dos Riot IDs de LoL etiquetadas.
    expect(json.description).toContain('Faker#KR1');
    expect(json.description).toContain('FakerSecu#KR2');
    expect(json.description).toContain('LoL Principal');
    expect(json.description).toContain('LoL Secundaria');
    // Bloques de la Principal (rango + top 3) y rango de la secundaria.
    const nombres = (json.fields ?? []).map((field) => field.name);
    expect(nombres).toContain('🛡️ Solo/Dúo');
    expect(nombres).toContain('🏆 Top 3 campeones más jugados');
    expect(nombres).toContain('♻️ LoL Secundaria (Solo/Dúo)');
    const campoSecundaria = (json.fields ?? []).find(
      (f) => f.name === '♻️ LoL Secundaria (Solo/Dúo)',
    );
    expect(campoSecundaria?.value).toContain('Oro II');
  });

  it('degrada con claridad cuando falla Riot o no hay partidas de VALORANT', async () => {
    const profile: GameProfileData = {
      account: cuentaPrueba({ valorantEnabled: true, valorantRiotId: 'Rapha#LA1' }),
      lol: { riotId: 'Faker#KR1', summoner: null, ranks: null, masteries: null },
      lolSecundaria: null,
      valorant: { riotId: 'Rapha#LA1', rank: null, topAgentes: [], agentesNoDisponibles: true },
    };
    const embed = await buildGameProfileEmbed(profile, usuarioPrueba(), ddragonPrueba);
    const json = embed.toJSON();
    const valores = (json.fields ?? []).map((field) => field.value).join('\n');
    expect(valores).toContain('No se pudo consultar');
    expect(valores).toContain('Aún no hay partidas registradas');
  });
});
