import { describe, expect, it } from 'vitest';
import { RANK_ROLE_DEFS } from '../src/services/roleSyncService.js';
import {
  PREFIJO_ROL_AGENTE,
  VALORANT_RANK_ROLE_DEFS,
  nombreRolAgente,
  resolverTierValorant,
} from '../src/services/valorant/valorantRoleService.js';
import type { ValorantRankInfo } from '../src/services/valorant/valorantService.js';
import {
  DEFAULT_VALORANT_ROLE_BATCH_SIZE,
  DEFAULT_VALORANT_ROLE_SYNC_INTERVAL_MS,
} from '../src/workers/valorantRoleWorker.js';

/** MMR de prueba (misma forma que devuelve `ValorantService.getPlayerRankByPuuid`). */
function mmr(etiqueta: string | null, tier: string): ValorantRankInfo {
  return { etiqueta, tier, rankTier: 45, elo: 120 };
}

describe('resolverTierValorant (MMR → rol de rango de VALORANT)', () => {
  it('usa la etiqueta completa de Riot (currenttierpatched) en inglés', () => {
    expect(resolverTierValorant(mmr('Platinum 2', 'Platinum'))).toBe('Valorant Platino');
    expect(resolverTierValorant(mmr('Ascendant 1', 'Immortal'))).toBe('Valorant Ascendente');
    expect(resolverTierValorant(mmr('Radiant 245 RR', 'Radiant'))).toBe('Valorant Radiante');
    expect(resolverTierValorant(mmr('Iron 3', 'Iron'))).toBe('Valorant Hierro');
    expect(resolverTierValorant(mmr('Gold 1', 'Gold'))).toBe('Valorant Oro');
    expect(resolverTierValorant(mmr('Diamond 4', 'Diamond'))).toBe('Valorant Diamante');
    expect(resolverTierValorant(mmr('Immortal 1', 'Immortal'))).toBe('Valorant Inmortal');
    expect(resolverTierValorant(mmr('Bronze 2', 'Bronze'))).toBe('Valorant Bronce');
    expect(resolverTierValorant(mmr('Silver 3', 'Silver'))).toBe('Valorant Plata');
  });

  it('acepta etiquetas en español (alias) y sin etiqueta usa el tier', () => {
    expect(resolverTierValorant(mmr('Platino 3', 'Gold'))).toBe('Valorant Platino');
    expect(resolverTierValorant(mmr('Diamante 2', 'Diamante'))).toBe('Valorant Diamante');
    expect(resolverTierValorant(mmr(null, 'Radiant'))).toBe('Valorant Radiante');
    expect(resolverTierValorant(mmr(null, 'Platinum'))).toBe('Valorant Platino');
  });

  it('devuelve null sin rango, Unranked o tier desconocido', () => {
    expect(resolverTierValorant(null)).toBeNull();
    expect(resolverTierValorant(mmr('Unranked', 'Unranked'))).toBeNull();
    expect(resolverTierValorant(mmr(null, 'Unranked'))).toBeNull();
    expect(resolverTierValorant(mmr('', 'Desconocido'))).toBeNull();
  });
});

describe('familias de roles de VALORANT', () => {
  it('los roles de rango usan el prefijo "Valorant " y no chocan con los de LoL', () => {
    for (const def of VALORANT_RANK_ROLE_DEFS) {
      expect(def.name.startsWith('Valorant ')).toBe(true);
      const nombresLol = RANK_ROLE_DEFS.map((lol) => lol.name);
      expect(nombresLol).not.toContain(def.name);
    }
    // Nombres únicos dentro de la familia de VALORANT.
    const nombres = VALORANT_RANK_ROLE_DEFS.map((def) => def.name);
    expect(new Set(nombres).size).toBe(nombres.length);
  });

  it('cubre los 9 tiers competitivos de VALORANT', () => {
    const tiers = VALORANT_RANK_ROLE_DEFS.flatMap((def) => def.tiers);
    expect(tiers).toEqual([
      'IRON',
      'BRONZE',
      'SILVER',
      'GOLD',
      'PLATINUM',
      'DIAMOND',
      'ASCENDANT',
      'IMMORTAL',
      'RADIANT',
    ]);
  });

  it('el rol de agente usa el prefijo "Agente "', () => {
    expect(PREFIJO_ROL_AGENTE).toBe('Agente ');
    expect(nombreRolAgente('Jett')).toBe('Agente Jett');
    expect(nombreRolAgente('KAY/O')).toBe('Agente KAY/O');
  });
});

describe('worker de roles de VALORANT (constantes anti-saturación)', () => {
  it('el intervalo por defecto está en la ventana de 20–30 minutos', () => {
    expect(DEFAULT_VALORANT_ROLE_SYNC_INTERVAL_MS).toBeGreaterThanOrEqual(20 * 60 * 1_000);
    expect(DEFAULT_VALORANT_ROLE_SYNC_INTERVAL_MS).toBeLessThanOrEqual(30 * 60 * 1_000);
  });

  it('el lote por defecto está en la ventana de 3–5 cuentas', () => {
    expect(DEFAULT_VALORANT_ROLE_BATCH_SIZE).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_VALORANT_ROLE_BATCH_SIZE).toBeLessThanOrEqual(5);
  });
});