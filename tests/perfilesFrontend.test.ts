import { describe, expect, it } from 'vitest';
import {
  normalizarMiembroPerfil,
  normalizarRespuestaPerfiles,
} from '../web/src/lib/perfiles.js';

/**
 * Normalización del frontend de `GET /api/profiles` (`web/src/lib/perfiles.ts`):
 * la vista de `/perfiles` debe aceptar tanto el ARRAY RAÍZ de miembros como el
 * objeto envoltorio `{ updatedAt, perfiles }`, y proteger todos los campos
 * opcionales/`null` de cada miembro (`bio`, `cuentas`, `avatarUrl`, `nombre`)
 * para que el renderizado de React nunca excepciona (pantalla negra).
 */

/** Miembro completo con la forma exacta que devuelve el endpoint. */
const miembroCompleto = {
  discordId: '1557880079407906909',
  nombre: 'Rafa Lolen',
  avatarUrl: 'https://cdn.discordapp.com/avatars/1557880079407906909/abc.png',
  bio: 'Mid laner desdeSeason 10',
  cuentas: [
    {
      clave: 'lol-principal',
      juego: 'lol',
      riotId: 'Faker#KR1',
      etiquetaCuenta: 'principal',
      rango: {
        solo: {
          tier: 'GOLD',
          division: 'II',
          leaguePoints: 45,
          wins: 30,
          losses: 27,
          rank: 'Oro II · 45 LP',
        },
        flex: null,
        valorant: null,
      },
    },
  ],
};

describe('normalizarRespuestaPerfiles (forma de GET /api/profiles)', () => {
  it('acepta el array raíz directamente', () => {
    const resultado = normalizarRespuestaPerfiles([miembroCompleto]);
    expect(resultado).toHaveLength(1);
    expect(resultado[0]?.nombre).toBe('Rafa Lolen');
    expect(resultado[0]?.bio).toBe('Mid laner desdeSeason 10');
    expect(resultado[0]?.cuentas).toHaveLength(1);
    expect(resultado[0]?.cuentas[0]?.rango?.solo?.rank).toBe('Oro II · 45 LP');
  });

  it('acepta el objeto envoltorio { updatedAt, perfiles }', () => {
    const resultado = normalizarRespuestaPerfiles({
      updatedAt: '2026-12-31T00:00:00.000Z',
      perfiles: [miembroCompleto],
    });
    expect(resultado).toHaveLength(1);
    expect(resultado[0]?.discordId).toBe('1557880079407906909');
  });

  it('devuelve [] ante null, undefined, basura o envoltorios sin array', () => {
    expect(normalizarRespuestaPerfiles(null)).toEqual([]);
    expect(normalizarRespuestaPerfiles(undefined)).toEqual([]);
    expect(normalizarRespuestaPerfiles('basura')).toEqual([]);
    expect(normalizarRespuestaPerfiles({})).toEqual([]);
    expect(normalizarRespuestaPerfiles({ perfiles: null })).toEqual([]);
    expect(normalizarRespuestaPerfiles([])).toEqual([]);
  });
});

describe('normalizarMiembroPerfil (protección de campos opcionales/null)', () => {
  it('protege nombre, avatarUrl, bio y cuentas ausentes', () => {
    const normalizado = normalizarMiembroPerfil({ discordId: '1557880079407906910' });
    expect(normalizado.discordId).toBe('1557880079407906910');
    expect(normalizado.nombre).toBe('Miembro');
    expect(normalizado.bio).toBeNull();
    expect(normalizado.cuentas).toEqual([]);
    // Sin avatarUrl cae al embed determinista de Discord (mismo criterio que el backend).
    expect(normalizado.avatarUrl).toMatch(
      /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/,
    );
  });

  it('convierte bio undefined en null y conserva las cuentas presentes', () => {
    const normalizado = normalizarMiembroPerfil({ ...miembroCompleto, bio: undefined });
    expect(normalizado.bio).toBeNull();
    expect(normalizado.cuentas).toHaveLength(1);
    expect(normalizado.avatarUrl).toBe(miembroCompleto.avatarUrl);
  });

  it('tolera un miembro null y cuentas null', () => {
    expect(normalizarMiembroPerfil(null).discordId).toBe('');
    expect(normalizarMiembroPerfil(undefined).cuentas).toEqual([]);
    expect(
      normalizarMiembroPerfil({ ...miembroCompleto, cuentas: null }).cuentas,
    ).toEqual([]);
    expect(
      normalizarMiembroPerfil({ ...miembroCompleto, cuentas: 'no-es-array' }).cuentas,
    ).toEqual([]);
  });

  it('recorta el nombre y no acepta strings sin contenido', () => {
    expect(normalizarMiembroPerfil({ ...miembroCompleto, nombre: '   ' }).nombre).toBe('Miembro');
    expect(normalizarMiembroPerfil({ ...miembroCompleto, avatarUrl: '' }).avatarUrl).toMatch(
      /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\//,
    );
  });
});