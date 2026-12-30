import { describe, expect, it } from 'vitest';
import {
  detectarMencionesPeligrosas,
  esSnowflake,
  esUrlImagenValida,
  esWebhookUrlValida,
  normalizarColorEmbed,
  normalizarEmbedAdmin,
  parsearImagenBase64,
} from '../src/web/adminRoutes.js';

/**
 * Validaciones puras del panel de administración (`src/web/adminRoutes.ts`):
 * menciones peligrosas, colores de embed, imágenes base64, URLs y snowflakes.
 */

describe('detectarMencionesPeligrosas', () => {
  it('detecta @everyone y @here sin importar mayúsculas', () => {
    expect(detectarMencionesPeligrosas('hola @everyone')).toEqual(['@everyone']);
    expect(detectarMencionesPeligrosas('AVISO @HERE inmediato')).toEqual(['@here']);
    expect(detectarMencionesPeligrosas('@EVERYONE y @here juntos')).toEqual(['@everyone', '@here']);
  });

  it('acepta contenido sin menciones masivas (incluidas menciones explícitas controladas)', () => {
    expect(detectarMencionesPeligrosas('canal <#123456789012345678> y rol <@&123456789012345678>')).toEqual([]);
    expect(detectarMencionesPeligrosas('anuncio normal del panel')).toEqual([]);
  });
});

describe('normalizarColorEmbed', () => {
  it('acepta hex con y sin almohadilla', () => {
    expect(normalizarColorEmbed('#5865F2')).toBe(0x5865f2);
    expect(normalizarColorEmbed('ff4655')).toBe(0xff4655);
    expect(normalizarColorEmbed('#000000')).toBe(0);
    expect(normalizarColorEmbed('ffffff')).toBe(0xffffff);
  });

  it('acepta enteros 24 bits y rechaza cualquier otro formato', () => {
    expect(normalizarColorEmbed(0xc8aa6e)).toBe(0xc8aa6e);
    expect(normalizarColorEmbed(-1)).toBeNull();
    expect(normalizarColorEmbed(0x1000000)).toBeNull();
    expect(normalizarColorEmbed('#12345')).toBeNull();
    expect(normalizarColorEmbed('no-es-color')).toBeNull();
    expect(normalizarColorEmbed(null)).toBeNull();
    expect(normalizarColorEmbed({})).toBeNull();
  });
});

describe('parsearImagenBase64', () => {
  // 1x1 PNG válido en base64.
  const pngValido =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('convierte un data URL png/jpeg/gif/webp válido', () => {
    const imagen = parsearImagenBase64(pngValido);
    expect(imagen).not.toBeNull();
    expect(imagen?.nombreArchivo).toBe('imagen.png');
    expect(imagen?.buffer.length).toBeGreaterThan(0);

    const jpeg = parsearImagenBase64('data:image/jpeg;base64,AAAA');
    expect(jpeg?.nombreArchivo).toBe('imagen.jpg');
  });

  it('rechaza esquemas no permitidos o datos vacíos', () => {
    expect(parsearImagenBase64('https://ejemplo.com/imagen.png')).toBeNull();
    expect(parsearImagenBase64('data:image/svg+xml;base64,AAAA')).toBeNull();
    expect(parsearImagenBase64('data:image/png;base64,')).toBeNull();
    expect(parsearImagenBase64(123)).toBeNull();
    expect(parsearImagenBase64(null)).toBeNull();
  });
});

describe('validadores de URL y snowflakes', () => {
  it('esUrlImagenValida solo acepta https://', () => {
    expect(esUrlImagenValida('https://cdn.ejemplo.com/a.png')).toBe(true);
    expect(esUrlImagenValida('http://cdn.ejemplo.com/a.png')).toBe(false);
    expect(esUrlImagenValida('ftp://ejemplo.com/a.png')).toBe(false);
    expect(esUrlImagenValida(null)).toBe(false);
  });

  it('esWebhookUrlValida acepta webhooks de discord.com/discordapp.com', () => {
    expect(esWebhookUrlValida('https://discord.com/api/webhooks/123456789/abc')).toBe(true);
    expect(esWebhookUrlValida('https://discordapp.com/api/webhooks/123/abc')).toBe(true);
    expect(esWebhookUrlValida('https://ejemplo.com/webhook')).toBe(false);
  });

  it('esSnowflake exige 17–20 dígitos numéricos', () => {
    expect(esSnowflake('1557880079407906909')).toBe(true);
    expect(esSnowflake('123')).toBe(false);
    expect(esSnowflake('abc12345678901234567')).toBe(false);
  });
});

describe('normalizarEmbedAdmin', () => {
  it('normaliza un embed completo', () => {
    const embed = normalizarEmbedAdmin({
      title: 'Anuncio',
      description: 'Descripción',
      color: '#C8AA6E',
      url: 'https://ligoleyen.gg',
      thumbnailUrl: 'https://cdn.ejemplo.com/t.png',
      imageUrl: 'https://cdn.ejemplo.com/i.png',
      footerText: 'LOLSITO',
      fields: [{ name: 'Campo', value: 'Valor', inline: true }],
    });
    expect(embed?.title).toBe('Anuncio');
    expect(embed?.color).toBe(0xc8aa6e);
    expect(embed?.fields).toEqual([{ name: 'Campo', value: 'Valor', inline: true }]);
    expect(embed?.imagenPrincipalSubida).toBe(false);
  });

  it('rechaza colores, URLs y fields inválidos', () => {
    expect(() => normalizarEmbedAdmin({ color: 'rojo' })).toThrow();
    expect(() => normalizarEmbedAdmin({ url: 'http://inseguro.com' })).toThrow();
    expect(() => normalizarEmbedAdmin({ fields: 'no-lista' })).toThrow();
    expect(() => normalizarEmbedAdmin({ fields: [{ value: 'sin nombre' }] })).toThrow();
    expect(() =>
      normalizarEmbedAdmin({
        fields: Array.from({ length: 26 }, (_, i) => ({ name: `f${i}`, value: 'v' })),
      }),
    ).toThrow();
  });

  it('un embed vacío normalizado no lanza (sin título ni description)', () => {
    expect(() => normalizarEmbedAdmin({})).not.toThrow();
    expect(normalizarEmbedAdmin(null)).toBeNull();
  });
});