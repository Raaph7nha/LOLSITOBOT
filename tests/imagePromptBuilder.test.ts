import { describe, expect, it } from 'vitest';
import {
  PROMPT_LOG_MAX_LEN,
  REGLAS_NEGATIVAS_CRONICA_LOL,
  construirPromptCronicaLoL,
  sanitizarPromptParaLog,
} from '../src/services/imagePromptBuilder.js';
import { buildRoastImagePrompt } from '../src/services/roastImageService.js';
import { ANTI_TEXT_RULE, IMAGE_PROMPT_CLOSING } from '../src/services/geminiService.js';
import { loadConfig } from '../src/config/env.js';

/**
 * Pruebas del builder modular de prompts de crónica LoL
 * (`services/imagePromptBuilder.ts`), del sanitizado/truncado del prompt en
 * logs y de la validación Zod de las variables CLOUDFLARE_* de Workers AI.
 */

describe('construirPromptCronicaLoL (builder modular anti-alucinación)', () => {
  const promptCompleto = construirPromptCronicaLoL({
    championName: 'Yasuo',
    tituloDataDragon: 'the Unforgiven',
    rol: 'mid',
    kda: '8/2/11',
    resultado: 'victoria',
    contextHint: 'racha de 4 victorias',
  });

  it('incluye la identidad EXACTA del campeón (nombre + título + apariencia canónica)', () => {
    expect(promptCompleto).toContain('Champion "Yasuo"');
    expect(promptCompleto).toContain('the Unforgiven');
    expect(promptCompleto).toContain('Exact canonical appearance');
    expect(promptCompleto).toContain('Do not invent anatomy');
  });

  it('incluye el contexto de la partida (rol, KDA y mood de victoria)', () => {
    expect(promptCompleto).toContain('mid role');
    expect(promptCompleto).toContain('final score 8/2/11');
    expect(promptCompleto).toContain('triumphant victorious dynamic pose');
    expect(promptCompleto).toContain('Context: racha de 4 victorias.');
  });

  it('incluye la estética Runaterra/Hextech y la composición limpia', () => {
    expect(promptCompleto).toContain('Runaterra hextech aesthetic');
    expect(promptCompleto).toContain('clean uncluttered composition');
    expect(promptCompleto).toContain('single centered subject');
  });

  it('incluye las reglas negativas explícitas anti-alucinación', () => {
    expect(promptCompleto).toContain(REGLAS_NEGATIVAS_CRONICA_LOL);
    expect(promptCompleto).toContain('no extra horns');
    expect(promptCompleto).toContain('no fusion, merging or mixing with other champions');
    expect(promptCompleto).toContain('no second character');
  });

  it('arranca con la regla anti-texto y cierra con el cierre obligatorio', () => {
    expect(promptCompleto.startsWith(ANTI_TEXT_RULE)).toBe(true);
    expect(promptCompleto.endsWith(IMAGE_PROMPT_CLOSING)).toBe(true);
  });

  it('no nombra el juego ni mapas (cero artefactos de texto inventado)', () => {
    expect(promptCompleto).not.toMatch(/League of Legends/i);
    expect(promptCompleto).not.toContain("Summoner's Rift");
  });

  it('con datos mínimos sigue produciendo un prompt válido (sin "undefined" ni Context vacío)', () => {
    const minimo = construirPromptCronicaLoL({ championName: 'Ahri' });
    expect(minimo).toContain('Champion "Ahri"');
    expect(minimo).toContain('Runaterra hextech aesthetic');
    expect(minimo).toContain(REGLAS_NEGATIVAS_CRONICA_LOL);
    expect(minimo).not.toContain('undefined');
    expect(minimo).not.toContain('Context:');
    expect(minimo.startsWith(ANTI_TEXT_RULE)).toBe(true);
  });

  it('el mood depende del resultado (derrota y empate) con fallback a win', () => {
    const derrota = construirPromptCronicaLoL({ championName: 'Teemo', resultado: 'derrota' });
    expect(derrota).toContain('battered unbroken stance');

    const empate = construirPromptCronicaLoL({ championName: 'Teemo', resultado: 'empate' });
    expect(empate).toContain('steadfast determined stance');

    // Sin `resultado`, `win` decide el mood.
    const victoriaPorWin = construirPromptCronicaLoL({ championName: 'Teemo', win: true });
    expect(victoriaPorWin).toContain('triumphant victorious dynamic pose');
  });

  it('es determinista: las mismas entradas producen el mismo prompt', () => {
    const datos = { championName: 'Jinx', kda: '12/4/7', resultado: 'victoria' as const };
    expect(construirPromptCronicaLoL(datos)).toBe(construirPromptCronicaLoL(datos));
  });
});

describe('sanitizarPromptParaLog (logs estructurados sin saturar Render)', () => {
  it('colapsa saltos de línea, tabs y espacios múltiples', () => {
    expect(sanitizarPromptParaLog('hola\nmundo\r\n\t  sí   aquí')).toBe('hola mundo sí aquí');
  });

  it('trunca a la longitud máxima marcando los caracteres omitidos', () => {
    const largo = 'a'.repeat(500);
    const saneado = sanitizarPromptParaLog(largo);
    expect(saneado.length).toBeLessThanOrEqual(PROMPT_LOG_MAX_LEN + 20);
    expect(saneado.startsWith('a'.repeat(PROMPT_LOG_MAX_LEN))).toBe(true);
    expect(saneado).toContain(`[+${500 - PROMPT_LOG_MAX_LEN} caracteres]`);
  });

  it('respeta un maxLen personalizado y no toca prompts cortos', () => {
    expect(sanitizarPromptParaLog('corto', 10)).toBe('corto');
    expect(sanitizarPromptParaLog('abcde', 3)).toBe('abc… [+2 caracteres]');
  });

  it('nunca devuelve vacío (marcador para entradas sin contenido)', () => {
    expect(sanitizarPromptParaLog('')).toBe('(vacío)');
    expect(sanitizarPromptParaLog('   \n\t ')).toBe('(vacío)');
  });
});

describe('buildRoastImagePrompt (delegación al builder modular)', () => {
  it('mantiene el contrato histórico: anti-texto al frente, campeón y Context', () => {
    const prompt = buildRoastImagePrompt('Yasuo', true, 'KDA 12/2/6');
    expect(prompt.startsWith(ANTI_TEXT_RULE)).toBe(true);
    expect(prompt).toContain('Yasuo');
    expect(prompt).toContain('Context: KDA 12/2/6.');
    expect(prompt).not.toMatch(/League of Legends/i);
    expect(prompt).toContain(REGLAS_NEGATIVAS_CRONICA_LOL);
  });
});

describe('validación Zod de las variables CLOUDFLARE_* (Workers AI)', () => {
  const baseEnv = {
    DISCORD_TOKEN: 'token-de-prueba',
    DISCORD_CLIENT_ID: '111111111111111111',
    DISCORD_GUILD_ID: '222222222222222222',
    DISCORD_CHANNEL_ID: '333333333333333333',
    RIOT_API_KEY: 'rgapi-test',
    DATABASE_URL: 'postgresql://usuario:clave@localhost:5432/lolbot',
  };

  it('expone cuenta, token y modelo cuando están definidos', () => {
    const config = loadConfig({
      ...baseEnv,
      CLOUDFLARE_ACCOUNT_ID: 'mi-cuenta',
      CLOUDFLARE_API_TOKEN: 'mi-token',
      CLOUDFLARE_IMAGE_MODEL: '@cf/black-forest-labs/flux-1-schnell',
    } as NodeJS.ProcessEnv);
    expect(config.cloudflareAccountId).toBe('mi-cuenta');
    expect(config.cloudflareApiToken).toBe('mi-token');
    expect(config.cloudflareImageModel).toBe('@cf/black-forest-labs/flux-1-schnell');
  });

  it('sin variables (o vacías) todo queda en null: fallback limpio a Data Dragon', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    expect(config.cloudflareAccountId).toBeNull();
    expect(config.cloudflareApiToken).toBeNull();
    expect(config.cloudflareImageModel).toBeNull();

    const vacias = loadConfig({
      ...baseEnv,
      CLOUDFLARE_ACCOUNT_ID: '   ',
      CLOUDFLARE_API_TOKEN: '',
      CLOUDFLARE_IMAGE_MODEL: '',
    } as NodeJS.ProcessEnv);
    expect(vacias.cloudflareAccountId).toBeNull();
    expect(vacias.cloudflareApiToken).toBeNull();
    expect(vacias.cloudflareImageModel).toBeNull();
  });
});