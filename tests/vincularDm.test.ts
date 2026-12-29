import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { BotContext } from '../src/types/bot.js';
import {
  buildVincularJuegoButtons,
  buildVincularModal,
  esBotonVincularDm,
  esModalVincularDm,
  manejarBotonVincularDm,
  manejarModalVincularDm,
  parseVincularJuego,
} from '../src/services/vincularDmService.js';
import {
  DM_FORMAT_HINT,
  DM_LINK_REMINDER,
  buildLinkReminderText,
  buildPersonalInviteText,
} from '../src/utils/dmReminder.js';
import { logger } from '../src/utils/logger.js';

// Los manejadores disparan roles y DM de confirmación en fire-and-forget: se
// mockean para probar sólo la lógica del flujo de vinculación por DM.
vi.mock('../src/services/roleSyncService.js', () => ({
  syncUserRolesAsync: vi.fn(),
}));
vi.mock('../src/services/linkNotificationService.js', () => ({
  sendLinkConfirmationDm: vi.fn(),
}));

// ── Parseo y detección de customIds ─────────────────────────────────────────

describe('parseVincularJuego / esBotonVincularDm / esModalVincularDm', () => {
  it('extrae el juego de botones y modales válidos', () => {
    expect(parseVincularJuego('vincular_juego:lol')).toBe('lol');
    expect(parseVincularJuego('vincular_juego:valorant')).toBe('valorant');
    expect(parseVincularJuego('vincular_juego:ambos')).toBe('ambos');
    expect(parseVincularJuego('vincular_modal:valorant')).toBe('valorant');
    expect(parseVincularJuego('vincular_modal:ambos')).toBe('ambos');
  });

  it('rechaza prefijos o juegos desconocidos', () => {
    expect(parseVincularJuego('vincular_juego:xyz')).toBeNull();
    expect(parseVincularJuego('vincular_modal:')).toBeNull();
    expect(parseVincularJuego('otro_cosa:valorant')).toBeNull();
    expect(parseVincularJuego('eventos_modal:abc')).toBeNull();
  });

  it('distingue botones y modales', () => {
    expect(esBotonVincularDm('vincular_juego:lol')).toBe(true);
    expect(esBotonVincularDm('vincular_modal:lol')).toBe(false);
    expect(esBotonVincularDm('vincular_juego:xyz')).toBe(false);
    expect(esBotonVincularDm('eventos_select')).toBe(false);
    expect(esModalVincularDm('vincular_modal:ambos')).toBe(true);
    expect(esModalVincularDm('vincular_juego:ambos')).toBe(false);
    expect(esModalVincularDm('eventos_modal:key')).toBe(false);
  });
});

// ── Builders de botones y modal ─────────────────────────────────────────────

describe('buildVincularJuegoButtons: tres botones LoL/VALORANT/Ambos', () => {
  it('construye una fila con los tres customId y etiquetas esperadas', () => {
    const filas = buildVincularJuegoButtons();
    expect(filas).toHaveLength(1);
    const botones = filas[0]!.toJSON().components as Array<Record<string, unknown>>;
    expect(botones).toHaveLength(3);
    expect(botones.map((boton) => boton.custom_id)).toEqual([
      'vincular_juego:lol',
      'vincular_juego:valorant',
      'vincular_juego:ambos',
    ]);
    expect(botones.map((boton) => boton.label)).toEqual(['LoL', 'VALORANT', 'Ambos']);
  });
});

describe('buildVincularModal', () => {
  it('usa el customId vincular_modal:<juego> y un TextInput riot_id obligatorio', () => {
    const json = buildVincularModal('valorant').toJSON();
    expect(json.custom_id).toBe('vincular_modal:valorant');
    expect(json.title).toBe('Vincular VALORANT');
    const input = (json.components as Array<Record<string, unknown>>)[0]!
      .components as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ custom_id: 'riot_id', required: true });

    expect(buildVincularModal('ambos').toJSON().title).toBe('Vincular LoL y VALORANT');
    expect(buildVincularModal('lol').toJSON().title).toBe('Vincular League of Legends');
  });
});

// ── Textos DM multi-juego ───────────────────────────────────────────────────

describe('textos DM multi-juego (LoL / VALORANT / Ambos)', () => {
  it('el recordatorio de bienvenida menciona los tres juegos y /vincular', () => {
    expect(DM_LINK_REMINDER).toContain('VALORANT');
    expect(DM_LINK_REMINDER).toContain('Ambos');
    expect(DM_LINK_REMINDER).toContain('/vincular');
    expect(DM_LINK_REMINDER).toContain('cuentas distintas');
  });

  it('la pista de formato también ofrece los botones y el comando', () => {
    expect(DM_FORMAT_HINT).toContain('Nombre#TAG');
    expect(DM_FORMAT_HINT).toContain('Ambos');
    expect(DM_FORMAT_HINT).toContain('/vincular');
  });

  it('la invitación personal de /sin-vincular también es multi-juego', () => {
    const texto = buildPersonalInviteText('Faker');
    expect(texto).toContain('Faker');
    expect(texto).toContain('VALORANT');
    expect(texto).toContain('Ambos');
  });

  it('la plantilla unificada explica los slots de juego y las cuentas separadas', () => {
    const texto = buildLinkReminderText('Faker');
    expect(texto).toContain('LoL (Principal)');
    expect(texto).toContain('LoL (Secundaria)');
    expect(texto).toContain('VALORANT');
    expect(texto).toContain('Ambos (LoL Principal + VALORANT)');
    expect(texto).toContain('/vincular Nombre#TAG');
    expect(texto).toContain('cuentas distintas');
    expect(texto).toContain('separado');
    expect(texto).toContain('ninguna sobrescribe');
    expect(texto).toContain('juego: LoL (Principal)` y `juego: VALORANT');
    expect(texto).toContain('Faker');
  });

  it('bienvenida (guildMemberAdd) e invitación (/sin-vincular) comparten la MISMA plantilla', () => {
    expect(DM_LINK_REMINDER).toBe(buildLinkReminderText(null));
    expect(buildPersonalInviteText('Faker')).toBe(buildLinkReminderText('Faker'));
    // La variante genérica saluda sin nombre (la personalizada, con él).
    expect(DM_LINK_REMINDER).toContain('👋 ¡Hola!');
    expect(DM_LINK_REMINDER).not.toContain('¡Hola Faker');
    expect(buildLinkReminderText('Faker')).toContain('¡Hola Faker!');
  });
});

// ── Manejadores del flujo DM (botón → modal → AccountService) ───────────────

describe('manejadores del flujo de vinculación por DM', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Contexto mínimo (sin rol de verificado): sólo `accounts` y `config`. */
  function contextoFake(accounts: Record<string, unknown>): BotContext {
    return {
      config: { verifiedRoleId: null, discordGuildId: 'guild-1' },
      accounts,
    } as unknown as BotContext;
  }

  /** Interacción de modal fake con espías para deferReply/editReply/reply. */
  function crearInteraccionModal(customId: string, riotId: string) {
    const deferReply = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const reply = vi.fn().mockResolvedValue(undefined);
    const interaccion = {
      customId,
      user: { id: 'usuario-1' },
      fields: { getTextInputValue: vi.fn().mockReturnValue(riotId) },
      deferReply,
      editReply,
      reply,
      client: { guilds: { fetch: vi.fn() } },
    };
    return {
      interaccion: interaccion as unknown as ModalSubmitInteraction,
      deferReply,
      editReply,
      reply,
    };
  }

  function contenidoDe(llamada: unknown): string {
    return String((llamada as Array<{ content?: string }>)[0]?.content ?? '');
  }

  it('el botón abre el modal del juego correspondiente (showModal)', async () => {
    const showModal = vi.fn().mockResolvedValue(undefined);
    const reply = vi.fn().mockResolvedValue(undefined);
    await manejarBotonVincularDm({
      customId: 'vincular_juego:valorant',
      showModal,
      reply,
    } as unknown as ButtonInteraction);
    expect(showModal).toHaveBeenCalledTimes(1);
    const modal = showModal.mock.calls[0]?.[0] as { toJSON(): { custom_id: string } };
    expect(modal.toJSON().custom_id).toBe('vincular_modal:valorant');
    expect(reply).not.toHaveBeenCalled();
  });

  it('Riot ID inválido: responde el error y no toca AccountService', async () => {
    const linkValorantSecondary = vi.fn();
    const { interaccion, deferReply, editReply, reply } = crearInteraccionModal(
      'vincular_modal:valorant',
      'no-es-un-riot-id',
    );
    await manejarModalVincularDm(interaccion, contextoFake({ linkValorantSecondary }));
    expect(reply).toHaveBeenCalledTimes(1);
    expect(contenidoDe(reply.mock.calls[0])).toContain('no es válido');
    expect(deferReply).not.toHaveBeenCalled();
    expect(editReply).not.toHaveBeenCalled();
    expect(linkValorantSecondary).not.toHaveBeenCalled();
  });

  it('juego valorant: usa linkValorantSecondary (valorant_enabled = TRUE vía upsert)', async () => {
    const linkValorantSecondary = vi.fn().mockResolvedValue({
      valorantRiotId: 'Faker#KR1',
      puuid: null,
      gameName: null,
      tagLine: null,
    });
    const { interaccion, deferReply, editReply } = crearInteraccionModal(
      'vincular_modal:valorant',
      'Faker#KR1',
    );
    await manejarModalVincularDm(interaccion, contextoFake({ linkValorantSecondary }));
    expect(linkValorantSecondary).toHaveBeenCalledWith('usuario-1', 'Faker#KR1', 'usuario-1');
    expect(deferReply).toHaveBeenCalledTimes(1);
    const contenido = contenidoDe(editReply.mock.calls[0]);
    expect(contenido).toContain('VALORANT');
    expect(contenido).toContain('Faker#KR1');
  });

  it('juego ambos: usa linkAccount con clearValorantSecondary true', async () => {
    const linkAccount = vi.fn().mockResolvedValue({
      user: { gameName: 'Faker', tagLine: 'KR1', valorantRiotId: null },
    });
    const { interaccion, editReply } = crearInteraccionModal(
      'vincular_modal:ambos',
      'Faker#KR1',
    );
    await manejarModalVincularDm(interaccion, contextoFake({ linkAccount }));
    expect(linkAccount).toHaveBeenCalledWith('usuario-1', 'Faker#KR1', 'usuario-1', {
      clearValorantSecondary: true,
    });
    expect(contenidoDe(editReply.mock.calls[0])).toContain('LoL y VALORANT');
  });

  it('juego lol: clearValorantSecondary false y muestra la cuenta VALORANT aparte', async () => {
    const linkAccount = vi.fn().mockResolvedValue({
      user: { gameName: 'Faker', tagLine: 'KR1', valorantRiotId: 'Otro#TAG' },
    });
    const { interaccion, editReply } = crearInteraccionModal(
      'vincular_modal:lol',
      'Faker#KR1',
    );
    await manejarModalVincularDm(interaccion, contextoFake({ linkAccount }));
    expect(linkAccount).toHaveBeenCalledWith('usuario-1', 'Faker#KR1', 'usuario-1', {
      clearValorantSecondary: false,
    });
    expect(contenidoDe(editReply.mock.calls[0])).toContain('Otro#TAG');
  });
});
