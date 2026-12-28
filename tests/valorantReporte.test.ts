import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VALORANT_COLORS } from '../src/config/constants.js';
import { calcularAcsPorRonda } from '../src/services/valorant/valorantService.js';
import {
  camposExtrasValorant,
  colorEmbedResultado,
  formatearKdaValorant,
  lineaCronicaValorant,
} from '../src/services/valorant/valorantReporteVisual.js';
import { logger } from '../src/utils/logger.js';

// ── ACS real por ronda (stats.score / rondas jugadas) ───────────────────────

describe('calcularAcsPorRonda: ACS real por ronda', () => {
  it('6226 en un 13-9 (22 rondas) se muestra como 283, no 6226', () => {
    expect(calcularAcsPorRonda(6226, 13, 9)).toBe(283);
  });

  it('sin rondas disponibles el divisor mínimo es 1', () => {
    expect(calcularAcsPorRonda(500, null, null)).toBe(500);
    expect(calcularAcsPorRonda(500, 0, 0)).toBe(500);
  });

  it('protege las anomalías de la API (NaN/negativos/cero → 0)', () => {
    expect(calcularAcsPorRonda(Number.NaN, 13, 9)).toBe(0);
    expect(calcularAcsPorRonda(-100, 13, 9)).toBe(0);
    expect(calcularAcsPorRonda(0, 13, 9)).toBe(0);
  });

  it('redondea al entero más cercano', () => {
    expect(calcularAcsPorRonda(100, 3, 1)).toBe(25); // 100/4 = 25 exacto
    expect(calcularAcsPorRonda(101, 3, 1)).toBe(25); // 25.25 → 25
    expect(calcularAcsPorRonda(103, 3, 1)).toBe(26); // 25.75 → 26
  });
});

// ── Color lateral dinámico del embed ────────────────────────────────────────

describe('colorEmbedResultado: verde victoria, rojo derrota, ámbar empate', () => {
  it('asigna el color según el resultado real', () => {
    expect(colorEmbedResultado({ won: true, draw: false })).toBe(VALORANT_COLORS.win);
    expect(colorEmbedResultado({ won: false, draw: false })).toBe(VALORANT_COLORS.loss);
  });

  it('el empate tiene prioridad sobre victoria/derrota', () => {
    expect(colorEmbedResultado({ won: true, draw: true })).toBe(VALORANT_COLORS.draw);
    expect(colorEmbedResultado({ won: false, draw: true })).toBe(VALORANT_COLORS.draw);
    expect(colorEmbedResultado({ won: true })).toBe(VALORANT_COLORS.win);
  });

  it('los tres colores son distintos y válidos para Discord (<= 0xFFFFFF)', () => {
    const colores = [VALORANT_COLORS.win, VALORANT_COLORS.loss, VALORANT_COLORS.draw];
    expect(new Set(colores).size).toBe(3);
    for (const color of colores) {
      expect(color).toBeLessThanOrEqual(0xffffff);
    }
  });
});

// ── Ratio K/D/A ─────────────────────────────────────────────────────────────

describe('formatearKdaValorant', () => {
  it('ratio con dos decimales y kills a secas con 0 muertes', () => {
    expect(formatearKdaValorant(12, 2)).toBe('6.00');
    expect(formatearKdaValorant(5, 0)).toBe('5');
    expect(formatearKdaValorant(3, 7)).toBe('0.43');
  });
});

// ── Línea de crónica contextual ─────────────────────────────────────────────

describe('lineaCronicaValorant: crónica contextual determinista', () => {
  const base = {
    won: true,
    draw: false,
    agent: 'Clove',
    map: 'Ascent',
    roundsWon: 13,
    roundsLost: 9,
    acs: 283,
    kills: 24,
    deaths: 8,
    assists: 5,
    esMvp: false,
  };

  it('victoria: menciona victoria, mapa, marcador, ACS y KDA', () => {
    const linea = lineaCronicaValorant(base);
    expect(linea).toContain('Victoria en Ascent');
    expect(linea).toContain('Clove');
    expect(linea).toContain('13 - 9');
    expect(linea).toContain('283');
    expect(linea).toContain('3.00');
    expect(linea).not.toContain('MVP');
  });

  it('MVP: destaca el match MVP', () => {
    expect(lineaCronicaValorant({ ...base, esMvp: true })).toContain('Match MVP');
  });

  it('derrota y empate tienen su propia línea', () => {
    expect(lineaCronicaValorant({ ...base, won: false })).toContain('Derrota en Ascent');
    expect(lineaCronicaValorant({ ...base, won: false })).toContain('24 bajas');
    expect(lineaCronicaValorant({ ...base, draw: true })).toContain('Empate');
  });
});

// ── Stats extra: solo cuando HenrikDev las envía ────────────────────────────

describe('camposExtrasValorant: Primeras sangres y Plantadas / Desactivadas', () => {
  it('sin datos no añade ningún campo (embed limpio)', () => {
    expect(camposExtrasValorant({})).toEqual([]);
    expect(
      camposExtrasValorant({ primerasSangres: null, plantadas: null, desactivadas: null }),
    ).toEqual([]);
  });

  it('añade primeras sangres cuando HenrikDev las envía', () => {
    expect(camposExtrasValorant({ primerasSangres: 2 })).toEqual([
      { name: '🩸 Primeras sangres', value: '2', inline: true },
    ]);
  });

  it('añade plantadas/desactivadas (con guion largo si solo viene una)', () => {
    expect(camposExtrasValorant({ plantadas: 3, desactivadas: 1 })).toEqual([
      { name: '💣 Plantadas / Desactivadas', value: '3 / 1', inline: true },
    ]);
    expect(camposExtrasValorant({ desactivadas: 2 })[0]?.value).toBe('— / 2');
  });

  it('ignora valores no finitos o negativos', () => {
    expect(camposExtrasValorant({ primerasSangres: Number.NaN })).toEqual([]);
    expect(camposExtrasValorant({ plantadas: -1, desactivadas: -1 })).toEqual([]);
  });
});

// ── Catálogo oficial de agentes: retrato (displayIcon) con caché ────────────

describe('valorantAgentCatalog: descripción y displayIcon oficiales', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    // Módulo fresco por prueba: la caché en memoria del catálogo se reinicia.
    vi.resetModules();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function respuestaAgentes(): Response {
    return new Response(
      JSON.stringify({
        data: [
          {
            displayName: 'Clove',
            description: 'Clove dandles with death and the immortal essence of the dead.',
            displayIcon: 'https://media.valorant-api.com/agents/clove/displayicon.png',
          },
          {
            displayName: 'Neon',
            description: 'Neon rides the fast lines of electric energy.',
            displayIcon: 'https://media.valorant-api.com/agents/neon/displayicon.png',
          },
        ],
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  }

  it('devuelve descripción y displayIcon por nombre y cachea la lista (1 petición)', async () => {
    fetchMock.mockResolvedValue(respuestaAgentes());
    const {
      getValorantAgentDisplayIcon,
      getValorantAgentInfo,
      getValorantAgentOfficialDescription,
    } = await import('../src/services/valorant/valorantAgentCatalog.js');

    expect(await getValorantAgentDisplayIcon('Clove')).toBe(
      'https://media.valorant-api.com/agents/clove/displayicon.png',
    );
    expect(await getValorantAgentOfficialDescription('clove')).toBe(
      'Clove dandles with death and the immortal essence of the dead.',
    );
    // Agente desconocido → null (el embed se publica sin retrato).
    expect(await getValorantAgentInfo('AgenteInexistente')).toBeNull();
    // Segunda lectura: caché en memoria (una única petición a valorant-api.com).
    expect(await getValorantAgentDisplayIcon('Neon')).toBe(
      'https://media.valorant-api.com/agents/neon/displayicon.png',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('valorant-api.com/v1/agents');
  });

  it('si la API falla devuelve null (el embed se publica sin retrato)', async () => {
    fetchMock.mockResolvedValue(new Response('error', { status: 500 }));
    const { getValorantAgentDisplayIcon, getValorantAgentOfficialDescription } = await import(
      '../src/services/valorant/valorantAgentCatalog.js'
    );
    expect(await getValorantAgentDisplayIcon('Clove')).toBeNull();
    expect(await getValorantAgentOfficialDescription('Clove')).toBeNull();
  });
});