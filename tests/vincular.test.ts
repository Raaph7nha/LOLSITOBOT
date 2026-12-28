import { describe, expect, it } from 'vitest';
import { data as desvincularData } from '../src/commands/desvincular.js';
import { data as vincularData } from '../src/commands/vincular.js';

/** Choices de la opción `juego` de un comando (nombre/valor tal cual se ven en Discord). */
function choicesDeJuego(json: ReturnType<typeof vincularData.toJSON>): Array<{ name?: string; value?: string }> {
  const opcion = json.options?.find((option) => option.name === 'juego');
  return (opcion?.choices ?? []) as Array<{ name?: string; value?: string }>;
}

describe('/vincular: opciones del comando `juego`', () => {
  it('usa las etiquetas limpias Ambos (LoL y VALORANT) / Solo LoL / Solo VALORANT', () => {
    const choices = choicesDeJuego(vincularData.toJSON());
    expect(choices).toEqual([
      { name: 'Ambos (LoL y VALORANT)', value: 'ambos' },
      { name: 'Solo LoL', value: 'lol' },
      { name: 'Solo VALORANT', value: 'valorant' },
    ]);
    // Ninguna etiqueta vuelve a decir "cuenta principal" ni "cuenta secundaria".
    for (const choice of choices) {
      expect(choice.name).not.toMatch(/principal|secundaria/i);
    }
  });

  it('mantiene la opción `riot_id` obligatoria y `usuario` opcional', () => {
    const json = vincularData.toJSON();
    const riotId = json.options?.find((option) => option.name === 'riot_id');
    const usuario = json.options?.find((option) => option.name === 'usuario');
    expect(riotId?.required).toBe(true);
    expect(usuario?.required).toBeFalsy();
  });
});

describe('/desvincular: opciones del comando `juego`', () => {
  it('no usa las etiquetas "cuenta principal" ni "cuenta secundaria"', () => {
    const choices = choicesDeJuego(desvincularData.toJSON());
    expect(choices.length).toBeGreaterThan(0);
    for (const choice of choices) {
      expect(choice.name).not.toMatch(/principal|secundaria/i);
    }
  });
});