import { describe, expect, it } from 'vitest';
import { data as desvincularData } from '../src/commands/desvincular.js';
import { data as vincularData } from '../src/commands/vincular.js';

/** Choices de la opción `juego` de un comando (nombre/valor tal cual se ven en Discord). */
function choicesDeJuego(json: ReturnType<typeof vincularData.toJSON>): Array<{ name?: string; value?: string }> {
  const opcion = json.options?.find((option) => option.name === 'juego');
  return (opcion?.choices ?? []) as Array<{ name?: string; value?: string }>;
}

describe('/vincular: opciones del comando `juego`', () => {
  it('expone los 4 slots: LoL (Principal), LoL (Secundaria), VALORANT y Ambos', () => {
    const choices = choicesDeJuego(vincularData.toJSON());
    expect(choices).toEqual([
      { name: 'LoL (Principal)', value: 'lol' },
      { name: 'LoL (Secundaria)', value: 'lol_secundaria' },
      { name: 'VALORANT', value: 'valorant' },
      { name: 'Ambos (LoL Principal + VALORANT)', value: 'ambos' },
    ]);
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
