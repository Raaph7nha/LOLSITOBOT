import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';

const baseEnv = {
  DISCORD_TOKEN: 'token-de-prueba',
  DISCORD_CLIENT_ID: '111111111111111111',
  DISCORD_GUILD_ID: '222222222222222222',
  DISCORD_CHANNEL_ID: '333333333333333333',
  RIOT_API_KEY: 'rgapi-test',
  DATABASE_URL: 'postgresql://usuario:clave@localhost:5432/lolbot',
};

describe('loadConfig: vinculación obligatoria', () => {
  it('sin variables opcionales: rol nulo y bienvenida cae en DISCORD_CHANNEL_ID', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    expect(config.verifiedRoleId).toBeNull();
    expect(config.welcomeChannelId).toBe('333333333333333333');
  });

  it('respeta VERIFIED_ROLE_ID y WELCOME_CHANNEL_ID explícitos', () => {
    const config = loadConfig({
      ...baseEnv,
      VERIFIED_ROLE_ID: '444444444444444444',
      WELCOME_CHANNEL_ID: '555555555555555555',
    } as NodeJS.ProcessEnv);
    expect(config.verifiedRoleId).toBe('444444444444444444');
    expect(config.welcomeChannelId).toBe('555555555555555555');
  });

  it('trata variables opcionales vacías o con espacios como no definidas', () => {
    const config = loadConfig({
      ...baseEnv,
      VERIFIED_ROLE_ID: '',
      WELCOME_CHANNEL_ID: '   ',
    } as NodeJS.ProcessEnv);
    expect(config.verifiedRoleId).toBeNull();
    expect(config.welcomeChannelId).toBe('333333333333333333');
  });

  it('rechaza snowflakes inválidos en las variables opcionales', () => {
    expect(() =>
      loadConfig({ ...baseEnv, VERIFIED_ROLE_ID: 'no-es-un-id' } as NodeJS.ProcessEnv),
    ).toThrow();
    expect(() =>
      loadConfig({ ...baseEnv, WELCOME_CHANNEL_ID: '123' } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});

describe('loadConfig: base de datos PostgreSQL', () => {
  it('expone databaseUrl desde DATABASE_URL', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    expect(config.databaseUrl).toBe('postgresql://usuario:clave@localhost:5432/lolbot');
  });

  it('requiere DATABASE_URL', () => {
    const sinDatabaseUrl: Record<string, string> = { ...baseEnv };
    delete sinDatabaseUrl.DATABASE_URL;
    expect(() => loadConfig(sinDatabaseUrl as NodeJS.ProcessEnv)).toThrow(/DATABASE_URL/);
  });
});

describe('loadConfig: canal de anuncios de eventos', () => {
  it('por defecto es 1557904479213461615 (#clash-torneos)', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    expect(config.eventsChannelId).toBe('1557904479213461615');
  });

  it('respeta el override EVENTS_CHANNEL_ID', () => {
    const config = loadConfig({
      ...baseEnv,
      EVENTS_CHANNEL_ID: '444444444444444444',
    } as NodeJS.ProcessEnv);
    expect(config.eventsChannelId).toBe('444444444444444444');
  });

  it('trata EVENTS_CHANNEL_ID vacío o con espacios como no definido', () => {
    const config = loadConfig({
      ...baseEnv,
      EVENTS_CHANNEL_ID: '   ',
    } as NodeJS.ProcessEnv);
    expect(config.eventsChannelId).toBe('1557904479213461615');
  });

  it('rechaza snowflakes inválidos en EVENTS_CHANNEL_ID', () => {
    expect(() =>
      loadConfig({ ...baseEnv, EVENTS_CHANNEL_ID: '123' } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});
