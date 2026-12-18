import { describe, expect, it } from 'vitest';
import { InvalidRiotIdError } from '../src/utils/errors.js';
import { parseRiotId } from '../src/utils/text.js';

describe('parseRiotId', () => {
  it('acepta el formato clásico Nombre#TAG', () => {
    expect(parseRiotId('Faker#KR1')).toEqual({ gameName: 'Faker', tagLine: 'KR1' });
  });

  it('acepta TAG con espacios internos', () => {
    expect(parseRiotId('KtadorDKalista#x ZOE')).toEqual({
      gameName: 'KtadorDKalista',
      tagLine: 'x ZOE',
    });
  });

  it('recorta espacios alrededor del separador y del TAG', () => {
    expect(parseRiotId('  Amigo # LA1  ')).toEqual({ gameName: 'Amigo', tagLine: 'LA1' });
  });

  it('acepta TAG de exactamente 3 y 5 caracteres con espacios', () => {
    expect(parseRiotId('Uno#a B')).toEqual({ gameName: 'Uno', tagLine: 'a B' });
    expect(parseRiotId('Cinco#a b C')).toEqual({ gameName: 'Cinco', tagLine: 'a b C' });
  });

  it('rechaza TAG con menos de 3 caracteres', () => {
    expect(() => parseRiotId('Faker#K1')).toThrow(InvalidRiotIdError);
    expect(() => parseRiotId('Faker#a ')).toThrow(InvalidRiotIdError);
  });

  it('rechaza TAG con más de 5 caracteres', () => {
    expect(() => parseRiotId('Faker#ABCDEF')).toThrow(InvalidRiotIdError);
    expect(() => parseRiotId('Faker#a b CD')).toThrow(InvalidRiotIdError);
  });

  it('rechaza TAG con caracteres no alfanuméricos', () => {
    expect(() => parseRiotId('Faker#K-1')).toThrow(InvalidRiotIdError);
    expect(() => parseRiotId('Faker#K_1')).toThrow(InvalidRiotIdError);
    expect(() => parseRiotId('Faker#K.1')).toThrow(InvalidRiotIdError);
  });

  it('rechaza nombres de más de 16 caracteres', () => {
    expect(() => parseRiotId('Nombremaslargoqelimi#LA1')).toThrow(InvalidRiotIdError);
  });

  it('rechaza IDs sin separador o con separador inválido', () => {
    expect(() => parseRiotId('FakerKR1')).toThrow(InvalidRiotIdError);
    expect(() => parseRiotId('#KR1')).toThrow(InvalidRiotIdError);
    expect(() => parseRiotId('Faker#')).toThrow(InvalidRiotIdError);
    expect(() => parseRiotId('')).toThrow(InvalidRiotIdError);
  });

  it('usa el último # como separador', () => {
    expect(parseRiotId('Nombre#Con#TAG')).toEqual({
      gameName: 'Nombre#Con',
      tagLine: 'TAG',
    });
  });
});
