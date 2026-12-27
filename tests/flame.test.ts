import { describe, expect, it } from 'vitest';
import { classifyPerformance, getFlameMessage, getStreakAlert } from '../src/utils/flame.js';

const base = {
  win: true,
  kills: 5,
  deaths: 2,
  assists: 5,
  damageToChampions: 30000,
  teamDamage: 80000,
  teamKills: 15,
  durationSeconds: 1800,
  role: 'MIDDLE',
};

describe('classifyPerformance', () => {
  it('detecta carry 1v9 con victoria', () => {
    expect(
      classifyPerformance({ ...base, kills: 15, deaths: 2, assists: 5, damageToChampions: 40000 }),
    ).toBe('hard_carry');
  });

  it('detecta victoria cargado', () => {
    expect(classifyPerformance({ ...base, deaths: 9, kills: 8, assists: 4 })).toBe('carried');
  });

  it('detecta alimentación profesional en derrota', () => {
    expect(classifyPerformance({ ...base, win: false, deaths: 9 })).toBe('int_feast');
  });
});

describe('getFlameMessage', () => {
  it('siempre devuelve un mensaje con KDA y participación', () => {
    const mensaje = getFlameMessage(base, 42);
    expect(mensaje.text.length).toBeGreaterThan(0);
    expect(mensaje.kda).toBeGreaterThan(0);
    expect(mensaje.killParticipation).toBeGreaterThan(0);
  });
});

describe('getStreakAlert', () => {
  it('no alerta con rachas de menos de 3', () => {
    expect(getStreakAlert({ kind: 'loss', count: 2 })).toBeNull();
    expect(getStreakAlert(null)).toBeNull();
  });

  it('alerta tilt con 3 derrotas', () => {
    const alerta = getStreakAlert({ kind: 'loss', count: 3 });
    expect(alerta?.title).toBe('Modo tilt activado');
  });

  it('celebra rachas de 3 victorias', () => {
    const alerta = getStreakAlert({ kind: 'win', count: 3 });
    expect(alerta?.title).toBe('Racha en llamas');
  });
});
