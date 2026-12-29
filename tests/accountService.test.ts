import { describe, expect, it } from 'vitest';
import { AccountService } from '../src/services/accountService.js';
import type { BotDatabase } from '../src/db/database.js';
import type { RiotService } from '../src/services/riot/riotService.js';
import type { ValorantService } from '../src/services/valorant/valorantService.js';
import type { LinkedAccount, LinkedUser, RankSet } from '../src/types/app.js';
import type { RankSnapshot } from '../src/types/riot.js';
import {
  AccountAlreadyLinkedError,
  LolSameAccountInBothSlotsError,
} from '../src/utils/errors.js';

/**
 * Pruebas de AISLAMIENTO de `AccountService` (LoL ↔ VALORANT) con una base de
 * datos falsa en memoria: vincular/actualizar un juego NUNCA debe borrar ni
 * desactivar el bloque del otro juego, según el contrato de `/vincular`:
 *
 * - `juego: lol`: solo campos de LoL; conserva `valorant_riot_id`,
 *   `valorant_puuid` y `valorant_enabled` de una cuenta de VALORANT existente
 *   (propia o por fallback de `juego: ambos`).
 * - `juego: valorant`: solo `valorant_riot_id`/`valorant_puuid` +
 *   `valorant_enabled = TRUE`; los datos de LoL quedan intactos.
 * - `juego: ambos`: misma Riot ID para ambos bloques + `valorant_enabled =
 *   TRUE` (limpia una cuenta de VALORANT previa distinta).
 */

interface FilaFake extends LinkedAccount {}

/** Campos neutros del slot secundario de LoL para filas nuevas. */
function secundariasNeutras() {
  return {
    lolSecondaryPuuid: null,
    lolSecondaryGameName: null,
    lolSecondaryTagLine: null,
  };
}

/** BD falsa en memoria con la semántica relevante de `linked_users`. */
class FalsoBaseDatos {
  readonly filas = new Map<string, FilaFake>();

  async getLinkedUserByPuuid(puuid: string): Promise<LinkedUser | null> {
    for (const fila of this.filas.values()) {
      if (fila.puuid === puuid) return fila as LinkedUser;
    }
    return null;
  }

  async getLinkedUserByDiscordId(discordId: string): Promise<LinkedUser | null> {
    const fila = this.filas.get(discordId);
    if (!fila || fila.puuid === null || fila.gameName === null || fila.tagLine === null) {
      return null;
    }
    return fila as LinkedUser;
  }

  async getLinkedAccountByDiscordId(discordId: string): Promise<LinkedAccount | null> {
    // Igual que la BD real: cada consulta devuelve una COPIA de la fila (las
    // mutaciones posteriores no alteran el objeto ya entregado).
    const fila = this.filas.get(discordId);
    return fila ? { ...fila } : null;
  }

  async updateLinkedUserIdentity(
    discordId: string,
    gameName: string,
    tagLine: string,
  ): Promise<void> {
    const fila = this.filas.get(discordId);
    if (!fila) return;
    fila.gameName = gameName;
    fila.tagLine = tagLine;
  }

  async clearValorantSecondaryAccount(discordId: string): Promise<void> {
    const fila = this.filas.get(discordId);
    if (!fila) return;
    fila.valorantRiotId = null;
    fila.valorantPuuid = null;
  }

  async setValorantEnabled(discordId: string, enabled: boolean): Promise<void> {
    const fila = this.filas.get(discordId);
    if (!fila) return;
    fila.valorantEnabled = enabled;
  }

  async replaceLinkedAccount(
    usuario: { discordId: string; puuid: string; gameName: string; tagLine: string },
    _ranks: RankSnapshot[],
    _baselineMatchIds: string[],
    historyInitialized: boolean,
    _linkedByDiscordId: string | null,
    preserveValorantSecondary = true,
  ): Promise<void> {
    const existente = this.filas.get(usuario.discordId) ?? null;
    const conservaValorant =
      preserveValorantSecondary && (existente?.valorantRiotId ?? null) !== null;
    // El slot secundario de LoL es independiente: sobrevive a la
    // re-vinculación de la cuenta Principal (igual que la BD real), salvo
    // que la nueva Principal tenga el MISMO PUID (entonces se limpia).
    const conservaSecundaria =
      existente?.lolSecondaryPuuid != null &&
      existente.lolSecondaryPuuid !== usuario.puuid;
    this.filas.set(usuario.discordId, {
      discordId: usuario.discordId,
      puuid: usuario.puuid,
      gameName: usuario.gameName,
      tagLine: usuario.tagLine,
      historyInitialized,
      linkedAt: new Date().toISOString(),
      linkedByDiscordId: null,
      linkDmNotifiedAt: null,
      alertMode: 'normal',
      valorantRiotId: conservaValorant ? existente!.valorantRiotId : null,
      valorantPuuid: conservaValorant ? existente!.valorantPuuid : null,
      valorantEnabled: false,
      ...(conservaSecundaria
        ? {
            lolSecondaryPuuid: existente!.lolSecondaryPuuid,
            lolSecondaryGameName: existente!.lolSecondaryGameName,
            lolSecondaryTagLine: existente!.lolSecondaryTagLine,
          }
        : secundariasNeutras()),
    });
  }

  async upsertValorantOnlyAccount(
    discordId: string,
    valorantRiotId: string,
    valorantPuuid: string | null,
    _linkedByDiscordId: string | null = null,
  ): Promise<void> {
    const existente = this.filas.get(discordId);
    if (existente) {
      existente.valorantRiotId = valorantRiotId;
      existente.valorantPuuid = valorantPuuid;
      existente.valorantEnabled = true;
      return;
    }
    this.filas.set(discordId, {
      discordId,
      puuid: null,
      gameName: null,
      tagLine: null,
      historyInitialized: false,
      linkedAt: new Date().toISOString(),
      linkedByDiscordId: null,
      linkDmNotifiedAt: null,
      alertMode: 'normal',
      valorantRiotId,
      valorantPuuid,
      valorantEnabled: true,
      ...secundariasNeutras(),
    });
  }

  // ── Slot secundario de LoL (espejo de `BotDatabase`) ──

  async getLinkedDiscordIdByLolSecondaryPuuid(puuid: string): Promise<string | null> {
    for (const fila of this.filas.values()) {
      if (fila.lolSecondaryPuuid === puuid) return fila.discordId;
    }
    return null;
  }

  async upsertLolSecondaryAccount(
    discordId: string,
    puuid: string,
    gameName: string,
    tagLine: string,
  ): Promise<void> {
    const existente = this.filas.get(discordId);
    if (existente) {
      existente.lolSecondaryPuuid = puuid;
      existente.lolSecondaryGameName = gameName;
      existente.lolSecondaryTagLine = tagLine;
      return;
    }
    this.filas.set(discordId, {
      discordId,
      puuid: null,
      gameName: null,
      tagLine: null,
      historyInitialized: false,
      linkedAt: new Date().toISOString(),
      linkedByDiscordId: null,
      linkDmNotifiedAt: null,
      alertMode: 'normal',
      valorantRiotId: null,
      valorantPuuid: null,
      valorantEnabled: false,
      lolSecondaryPuuid: puuid,
      lolSecondaryGameName: gameName,
      lolSecondaryTagLine: tagLine,
    });
  }

  async insertMatchReport(): Promise<boolean> {
    // No-op: las líneas base no afectan estas pruebas de aislamiento.
    return true;
  }

  // ── Desvinculación por slot (espejo de `BotDatabase`) ──

  async unlinkAccount(discordId: string): Promise<LinkedAccount | null> {
    const fila = this.filas.get(discordId) ?? null;
    this.filas.delete(discordId);
    return fila;
  }

  async clearLolSecondaryAccount(discordId: string): Promise<void> {
    const fila = this.filas.get(discordId);
    if (!fila) return;
    fila.lolSecondaryPuuid = null;
    fila.lolSecondaryGameName = null;
    fila.lolSecondaryTagLine = null;
  }

  async promoteLolSecondaryToPrimary(discordId: string): Promise<LinkedAccount | null> {
    const fila = this.filas.get(discordId);
    if (!fila) return null;
    if (
      fila.lolSecondaryPuuid === null ||
      fila.lolSecondaryGameName === null ||
      fila.lolSecondaryTagLine === null
    ) {
      return fila;
    }
    // Igual que la BD real: devuelve la fila TAL COMO ESTABA antes de la
    // promoción (con la secundaria todavía poblada).
    const previo: LinkedAccount = { ...fila };
    fila.puuid = fila.lolSecondaryPuuid;
    fila.gameName = fila.lolSecondaryGameName;
    fila.tagLine = fila.lolSecondaryTagLine;
    fila.historyInitialized = true;
    fila.lolSecondaryPuuid = null;
    fila.lolSecondaryGameName = null;
    fila.lolSecondaryTagLine = null;
    return previo;
  }

  async clearLolPrimaryAccount(discordId: string): Promise<void> {
    const fila = this.filas.get(discordId);
    if (!fila || fila.puuid === null) return;
    fila.puuid = null;
    fila.gameName = null;
    fila.tagLine = null;
  }

  async getRankState(): Promise<null> {
    return null;
  }

  async saveRankState(): Promise<void> {
    // No-op: las pruebas de aislamiento no dependen del estado de rangos.
  }

  /**
   * Espeja la semántica real: `mapLinkedUser` devuelve null en filas
   * solo-VALORANT (campos de LoL a NULL), así que la deduplicación por PUID
   * de VALORANT no ve dueños que son filas exclusivas de VALORANT.
   */
  async getLinkedUserByValorantPuuid(puuid: string): Promise<LinkedUser | null> {
    for (const fila of this.filas.values()) {
      if (fila.valorantPuuid !== puuid) continue;
      if (fila.puuid === null || fila.gameName === null || fila.tagLine === null) return null;
      return fila as LinkedUser;
    }
    return null;
  }
}

function snapshotRango(puuid: string, queueType: 'RANKED_SOLO_5x5' | 'RANKED_FLEX_SR'): RankSnapshot {
  return { puuid, queueType, tier: null, division: null, leaguePoints: 0, wins: 0, losses: 0 };
}

function crearServicios(): {
  servicio: AccountService;
  bd: FalsoBaseDatos;
} {
  const bd = new FalsoBaseDatos();
  const riot = {
    getAccountByRiotId: async (gameName: string, tagLine: string) => ({
      puuid: `pu-${gameName.toLowerCase()}`,
      gameName,
      tagLine,
    }),
    getSummonerByPuuid: async (puuid: string) => ({
      puuid,
      profileIconId: 1,
      summonerLevel: 1,
      revisionDate: 0,
    }),
    getRankSet: async (puuid: string): Promise<RankSet> => ({
      solo: snapshotRango(puuid, 'RANKED_SOLO_5x5'),
      flex: snapshotRango(puuid, 'RANKED_FLEX_SR'),
    }),
    getRankedMatchIds: async () => [],
  } as unknown as RiotService;
  const valorant = {
    getAccountByRiotId: async (gameName: string, tagLine: string) => ({
      puuid: `puv-${gameName.toLowerCase()}`,
      gameName,
      tagLine,
    }),
  } as unknown as ValorantService;
  const servicio = new AccountService(
    bd as unknown as BotDatabase,
    riot,
    5,
    valorant,
  );
  return { servicio, bd };
}

describe('AccountService: aislamiento LoL ↔ VALORANT en /vincular', () => {
  it('juego: lol (nuevo): guarda LoL y deja el poller de VALORANT apagado (sin 404)', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc1', 'Faker#KR1', 'dc1', { clearValorantSecondary: false });

    const cuenta = await bd.getLinkedAccountByDiscordId('dc1');
    expect(cuenta?.puuid).toBe('pu-faker');
    expect(cuenta?.gameName).toBe('Faker');
    expect(cuenta?.tagLine).toBe('KR1');
    // Miembro puramente de LoL: no se escanea en HenrikDev.
    expect(cuenta?.valorantEnabled).toBe(false);
    expect(cuenta?.valorantRiotId).toBeNull();
  });

  it('juego: valorant: activa el poller y guarda PUID SIN tocar los datos de LoL', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc1', 'Faker#KR1', 'dc1', { clearValorantSecondary: false });

    await servicio.linkValorantSecondary('dc1', 'OtroNick#LA1', 'dc1');

    const cuenta = await bd.getLinkedAccountByDiscordId('dc1');
    // Bloque VALORANT actualizado.
    expect(cuenta?.valorantRiotId).toBe('OtroNick#LA1');
    expect(cuenta?.valorantPuuid).toBe('puv-otronick');
    expect(cuenta?.valorantEnabled).toBe(true);
    // Bloque LoL intacto.
    expect(cuenta?.puuid).toBe('pu-faker');
    expect(cuenta?.gameName).toBe('Faker');
    expect(cuenta?.tagLine).toBe('KR1');
  });

  it('juego: valorant sin LoL previo: crea la fila solo-VALORANT (campos LoL a NULL)', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkValorantSecondary('dc9', 'SoloVal#LA1', 'dc9');

    const cuenta = await bd.getLinkedAccountByDiscordId('dc9');
    expect(cuenta?.puuid).toBeNull();
    expect(cuenta?.gameName).toBeNull();
    expect(cuenta?.tagLine).toBeNull();
    expect(cuenta?.valorantRiotId).toBe('SoloVal#LA1');
    expect(cuenta?.valorantEnabled).toBe(true);
    // La visión exclusiva de LoL no ve filas solo-VALORANT.
    expect(await bd.getLinkedUserByDiscordId('dc9')).toBeNull();
  });

  it('juego: lol re-vinculando la MISMA cuenta conserva la cuenta de VALORANT aparte', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc1', 'Faker#KR1', 'dc1', { clearValorantSecondary: false });
    await servicio.linkValorantSecondary('dc1', 'OtroNick#LA1', 'dc1');

    // Re-vinculación de la misma cuenta Riot solo a LoL: el bloque de
    // VALORANT (propio) NO se borra ni se desactiva.
    await servicio.linkAccount('dc1', 'Faker#KR1', 'dc1', { clearValorantSecondary: false });

    const cuenta = await bd.getLinkedAccountByDiscordId('dc1');
    expect(cuenta?.valorantRiotId).toBe('OtroNick#LA1');
    expect(cuenta?.valorantPuuid).toBe('puv-otronick');
    expect(cuenta?.valorantEnabled).toBe(true);
    expect(cuenta?.gameName).toBe('Faker');
  });

  it('juego: lol tras juego: ambos NO desactiva el poller (fallback de cuenta principal)', async () => {
    const { servicio, bd } = crearServicios();
    // Vinculación "ambos": la misma cuenta rige para ambos juegos
    // (valorant_enabled = TRUE, valorant_riot_id NULL → fallback).
    await servicio.linkAccount('dc2', 'Ambos#LA1', 'dc2', { clearValorantSecondary: true });
    let cuenta = await bd.getLinkedAccountByDiscordId('dc2');
    expect(cuenta?.valorantEnabled).toBe(true);
    expect(cuenta?.valorantRiotId).toBeNull();

    // Re-vinculación de la misma cuenta solo a LoL: el opt-in del poller se
    // CONSERVA (nunca se desactiva una cuenta que ya se estaba sondeando).
    await servicio.linkAccount('dc2', 'Ambos#LA1', 'dc2', { clearValorantSecondary: false });

    cuenta = await bd.getLinkedAccountByDiscordId('dc2');
    expect(cuenta?.valorantEnabled).toBe(true);
    expect(cuenta?.gameName).toBe('Ambos');
  });

  it('juego: ambos limpia una cuenta de VALORANT previa distinta y activa el poller', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkValorantSecondary('dc3', 'Vieja#LA1', 'dc3');
    await servicio.linkAccount('dc3', 'Faker#KR1', 'dc3', { clearValorantSecondary: true });

    const cuenta = await bd.getLinkedAccountByDiscordId('dc3');
    // La cuenta VALORANT previa distinta se limpia: la misma Riot ID rige
    // para ambos juegos y el poller queda activo (fallback).
    expect(cuenta?.valorantRiotId).toBeNull();
    expect(cuenta?.valorantPuuid).toBeNull();
    expect(cuenta?.valorantEnabled).toBe(true);
    expect(cuenta?.gameName).toBe('Faker');
    expect(cuenta?.puuid).toBe('pu-faker');
  });

  it('juego: lol sobre cuenta ajena conservada: re-vincular OTRA cuenta de LoL mantiene VALORANT', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc4', 'Viejo#KR1', 'dc4', { clearValorantSecondary: false });
    await servicio.linkValorantSecondary('dc4', 'Aparte#LA1', 'dc4');

    // Cambio de cuenta principal de LoL (juego: lol): la cuenta de VALORANT
    // propia sobrevive (se copia a la fila nueva y sigue habilitada).
    await servicio.linkAccount('dc4', 'Nuevo#KR1', 'dc4', { clearValorantSecondary: false });

    const cuenta = await bd.getLinkedAccountByDiscordId('dc4');
    expect(cuenta?.gameName).toBe('Nuevo');
    expect(cuenta?.puuid).toBe('pu-nuevo');
    expect(cuenta?.valorantRiotId).toBe('Aparte#LA1');
    expect(cuenta?.valorantEnabled).toBe(true);
  });
});

describe('AccountService: cuenta LoL Secundaria (slot independiente)', () => {
  it('juego: lol_secundaria guarda la secundaria SIN tocar el Principal ni VALORANT', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc1', 'Faker#KR1', 'dc1', { clearValorantSecondary: false });
    await servicio.linkValorantSecondary('dc1', 'OtroNick#LA1', 'dc1');

    await servicio.linkLolSecondary('dc1', 'Secu#EUW1', 'dc1');

    const cuenta = await bd.getLinkedAccountByDiscordId('dc1');
    // Slot secundario poblado.
    expect(cuenta?.lolSecondaryPuuid).toBe('pu-secu');
    expect(cuenta?.lolSecondaryGameName).toBe('Secu');
    expect(cuenta?.lolSecondaryTagLine).toBe('EUW1');
    // LoL Principal intacto (retrocompatibilidad: sigue siendo el Principal).
    expect(cuenta?.puuid).toBe('pu-faker');
    expect(cuenta?.gameName).toBe('Faker');
    // VALORANT intacto.
    expect(cuenta?.valorantRiotId).toBe('OtroNick#LA1');
    expect(cuenta?.valorantEnabled).toBe(true);
  });

  it('el mismo PUID no puede ocupar Principal y Secundaria del mismo miembro', async () => {
    const { servicio } = crearServicios();
    await servicio.linkAccount('dc2', 'Faker#KR1', 'dc2', { clearValorantSecondary: false });

    await expect(servicio.linkLolSecondary('dc2', 'Faker#KR1', 'dc2')).rejects.toThrow(
      LolSameAccountInBothSlotsError,
    );
  });

  it('un PUID que ya es el Principal de otro miembro se rechaza como secundaria', async () => {
    const { servicio } = crearServicios();
    await servicio.linkAccount('dc3', 'Faker#KR1', 'dc3', { clearValorantSecondary: false });

    await expect(servicio.linkLolSecondary('dc4', 'Faker#KR1', 'dc4')).rejects.toThrow(
      AccountAlreadyLinkedError,
    );
  });

  it('re-vincular la MISMA cuenta secundaria es idempotente (mismo slot)', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc5', 'Faker#KR1', 'dc5', { clearValorantSecondary: false });
    await servicio.linkLolSecondary('dc5', 'Secu#EUW1', 'dc5');
    await servicio.linkLolSecondary('dc5', 'Secu#EUW1', 'dc5');

    const cuenta = await bd.getLinkedAccountByDiscordId('dc5');
    expect(cuenta?.lolSecondaryPuuid).toBe('pu-secu');
    expect(cuenta?.puuid).toBe('pu-faker');
  });
});

describe('AccountService: desvinculación por slot (panel de vinculación)', () => {
  it('unlinkLolSecondary quita SOLO la secundaria (Principal y VALORANT intactos)', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc1', 'Faker#KR1', 'dc1', { clearValorantSecondary: false });
    await servicio.linkValorantSecondary('dc1', 'OtroNick#LA1', 'dc1');
    await servicio.linkLolSecondary('dc1', 'Secu#EUW1', 'dc1');

    const previo = await servicio.unlinkLolSecondary('dc1');
    expect(previo?.lolSecondaryGameName).toBe('Secu');

    const cuenta = await bd.getLinkedAccountByDiscordId('dc1');
    expect(cuenta?.lolSecondaryPuuid).toBeNull();
    expect(cuenta?.puuid).toBe('pu-faker');
    expect(cuenta?.valorantRiotId).toBe('OtroNick#LA1');
    expect(cuenta?.valorantEnabled).toBe(true);
  });

  it('unlinkLolSecondary devuelve null si el miembro no tiene secundaria', async () => {
    const { servicio } = crearServicios();
    await servicio.linkAccount('dc2', 'Faker#KR1', 'dc2', { clearValorantSecondary: false });
    expect(await servicio.unlinkLolSecondary('dc2')).toBeNull();
  });

  it('unlinkLolPrimary con secundaria: la PROMUEVE a principal y conserva VALORANT', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc3', 'Faker#KR1', 'dc3', { clearValorantSecondary: false });
    await servicio.linkValorantSecondary('dc3', 'OtroNick#LA1', 'dc3');
    await servicio.linkLolSecondary('dc3', 'Secu#EUW1', 'dc3');

    const previo = await servicio.unlinkLolPrimary('dc3');
    expect(previo?.gameName).toBe('Faker');
    expect(previo?.lolSecondaryGameName).toBe('Secu');

    const cuenta = await bd.getLinkedAccountByDiscordId('dc3');
    // La Secundaria pasó a ser el LoL Principal (no se perdió la cuenta).
    expect(cuenta?.puuid).toBe('pu-secu');
    expect(cuenta?.gameName).toBe('Secu');
    expect(cuenta?.tagLine).toBe('EUW1');
    expect(cuenta?.lolSecondaryPuuid).toBeNull();
    // El slot de VALORANT quedó intacto.
    expect(cuenta?.valorantRiotId).toBe('OtroNick#LA1');
    expect(cuenta?.valorantEnabled).toBe(true);
  });

  it('unlinkLolPrimary sin secundaria pero con VALORANT: solo limpia el LoL principal', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc4', 'Faker#KR1', 'dc4', { clearValorantSecondary: false });
    await servicio.linkValorantSecondary('dc4', 'OtroNick#LA1', 'dc4');

    await servicio.unlinkLolPrimary('dc4');

    const cuenta = await bd.getLinkedAccountByDiscordId('dc4');
    // Fila convertida en vinculada exclusivamente a VALORANT.
    expect(cuenta?.puuid).toBeNull();
    expect(cuenta?.gameName).toBeNull();
    expect(cuenta?.valorantRiotId).toBe('OtroNick#LA1');
    expect(cuenta?.valorantEnabled).toBe(true);
  });

  it('unlinkLolPrimary sin ningún otro vínculo: desvinculación completa (fila eliminada)', async () => {
    const { servicio, bd } = crearServicios();
    await servicio.linkAccount('dc5', 'Faker#KR1', 'dc5', { clearValorantSecondary: false });

    const previo = await servicio.unlinkLolPrimary('dc5');
    expect(previo?.gameName).toBe('Faker');
    expect(await bd.getLinkedAccountByDiscordId('dc5')).toBeNull();
  });

  it('unlinkLolPrimary devuelve null si el miembro no tiene LoL principal', async () => {
    const { servicio } = crearServicios();
    await servicio.linkValorantSecondary('dc6', 'SoloVal#LA1', 'dc6');
    expect(await servicio.unlinkLolPrimary('dc6')).toBeNull();
  });
});
