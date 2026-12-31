import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import type { ButtonInteraction, ModalSubmitInteraction, StringSelectMenuInteraction } from 'discord.js';
import type { LinkedAccount } from '../src/types/app.js';
import type { BotContext } from '../src/types/bot.js';
import {
  COOLDOWN_ACTUALIZACION_MS,
  PANEL_ENTIENDOS_PREFIX,
  PANEL_MODAL_PREFIX,
  PANEL_VINCULAR_ACTUALIZAR_BOTON,
  PANEL_VINCULAR_BOTON,
  PANEL_VINCULAR_DESVINCULAR_SELECT,
  PANEL_VINCULAR_SLOT_SELECT,
  PANEL_VINCULAR_VER_BOTON,
  SLOTS_VINCULACION,
  buildEntiendoButton,
  buildPanelVinculacionButtons,
  buildPanelVinculacionEmbed,
  buildPanelVinculacionModal,
  buildSlotSelectorRow,
  cooldownActualizacionRestanteMs,
  esBotonPanelVinculacion,
  esModalPanelVinculacion,
  esSelectPanelVinculacion,
  manejarBotonPanelVinculacion,
  manejarModalPanelVinculacion,
  manejarSelectPanelVinculacion,
  parsearSlotPanel,
  riotIdPrincipal,
  riotIdSecundaria,
  riotIdValorant,
  slotsDeCuenta,
} from '../src/services/panelVinculacionService.js';
import { commandCollection } from '../src/commands/index.js';
import { logger } from '../src/utils/logger.js';

// Los manejadores disparan roles y DM de confirmación en fire-and-forget (o de
// forma await para el feedback): se mockean para probar sólo la lógica del panel.
vi.mock('../src/services/roleSyncService.js', () => ({
  syncUserRoles: vi.fn(),
  syncUserRolesAsync: vi.fn(),
  // `panel-roles.ts` (en el grafo de comandos) importa estos símbolos: el
  // mock debe exportarlos todos o el enlace ESM falla.
  LINE_ROLE_DEFS: [],
  setManualLineRole: vi.fn(),
}));
vi.mock('../src/services/valorant/valorantRoleService.js', () => ({
  syncValorantUserRoles: vi.fn(),
  syncValorantRolesAsync: vi.fn(),
}));
vi.mock('../src/services/linkNotificationService.js', () => ({
  sendLinkConfirmationDm: vi.fn(),
}));

// ── Fábricas de datos ─────────────────────────────────────────────────────────

/** Fila `LinkedAccount` fake completa (todos los slots opcionales). */
function cuentaFake(partial: Partial<LinkedAccount> = {}): LinkedAccount {
  return {
    discordId: 'u1',
    puuid: 'pu1',
    gameName: 'Faker',
    tagLine: 'KR1',
    historyInitialized: true,
    linkedAt: '2026-01-01T00:00:00.000Z',
    linkedByDiscordId: null,
    linkDmNotifiedAt: null,
    alertMode: 'normal',
    valorantRiotId: null,
    valorantPuuid: null,
    valorantEnabled: false,
    lolSecondaryPuuid: null,
    lolSecondaryGameName: null,
    lolSecondaryTagLine: null,
    profileBio: null,
    ...partial,
  };
}

/** Contexto mínimo (sin rol de verificado): sólo `accounts` y `config`. */
function contextoFake(accounts: Record<string, unknown>): BotContext {
  return {
    config: { verifiedRoleId: null, discordGuildId: 'guild-1' },
    accounts,
  } as unknown as BotContext;
}

/** Interacción de botón fake con espías para reply/deferReply/editReply/showModal. */
function crearInteraccionBoton(customId: string, userId = 'u1') {
  const reply = vi.fn().mockResolvedValue(undefined);
  const deferReply = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const showModal = vi.fn().mockResolvedValue(undefined);
  const interaccion = {
    customId,
    user: { id: userId },
    member: {},
    reply,
    deferReply,
    editReply,
    showModal,
  };
  return {
    interaccion: interaccion as unknown as ButtonInteraction,
    reply,
    deferReply,
    editReply,
    showModal,
  };
}

/** Interacción de selector fake con espías para reply/update. */
function crearInteraccionSelect(customId: string, values: string[], userId = 'u1') {
  const reply = vi.fn().mockResolvedValue(undefined);
  const update = vi.fn().mockResolvedValue(undefined);
  const interaccion = {
    customId,
    user: { id: userId },
    values,
    reply,
    update,
  };
  return {
    interaccion: interaccion as unknown as StringSelectMenuInteraction,
    reply,
    update,
  };
}

/** Interacción de modal fake con espías para reply/deferReply/editReply. */
function crearInteraccionModal(customId: string, riotId: string, userId = 'u1') {
  const reply = vi.fn().mockResolvedValue(undefined);
  const deferReply = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const interaccion = {
    customId,
    user: { id: userId },
    member: {},
    fields: { getTextInputValue: vi.fn().mockReturnValue(riotId) },
    reply,
    deferReply,
    editReply,
  };
  return {
    interaccion: interaccion as unknown as ModalSubmitInteraction,
    reply,
    deferReply,
    editReply,
  };
}

function contenidoDe(llamada: unknown): string {
  return String((llamada as Array<{ content?: string }>)[0]?.content ?? '');
}

// ── Parseo y detección de customIds ───────────────────────────────────────────

describe('parsearSlotPanel / detectores del panel', () => {
  it('extrae el slot de botones `Lo entiendo` y modales válidos', () => {
    expect(parsearSlotPanel('panelvinc_entiendo:lol_principal')).toBe('lol_principal');
    expect(parsearSlotPanel('panelvinc_entiendo:lol_secundaria')).toBe('lol_secundaria');
    expect(parsearSlotPanel('panelvinc_entiendo:valorant')).toBe('valorant');
    expect(parsearSlotPanel('panelvinc_modal:valorant')).toBe('valorant');
  });

  it('rechaza prefijos o slots desconocidos', () => {
    expect(parsearSlotPanel('panelvinc_entiendo:xyz')).toBeNull();
    expect(parsearSlotPanel('panelvinc_modal:')).toBeNull();
    expect(parsearSlotPanel('vincular_modal:lol')).toBeNull();
    expect(parsearSlotPanel('panelvinc_vincular')).toBeNull();
  });

  it('distingue botones, selectores y modales del panel', () => {
    expect(esBotonPanelVinculacion(PANEL_VINCULAR_BOTON)).toBe(true);
    expect(esBotonPanelVinculacion(PANEL_VINCULAR_VER_BOTON)).toBe(true);
    expect(esBotonPanelVinculacion(PANEL_VINCULAR_ACTUALIZAR_BOTON)).toBe(true);
    expect(esBotonPanelVinculacion('panelvinc_entiendo:lol_principal')).toBe(true);
    expect(esBotonPanelVinculacion('panelvinc_entiendo:xyz')).toBe(false);
    expect(esBotonPanelVinculacion('vincular_juego:lol')).toBe(false);

    expect(esSelectPanelVinculacion(PANEL_VINCULAR_SLOT_SELECT)).toBe(true);
    expect(esSelectPanelVinculacion(PANEL_VINCULAR_DESVINCULAR_SELECT)).toBe(true);
    expect(esSelectPanelVinculacion('eventos_select')).toBe(false);

    expect(esModalPanelVinculacion('panelvinc_modal:valorant')).toBe(true);
    expect(esModalPanelVinculacion('panelvinc_modal:xyz')).toBe(false);
    expect(esModalPanelVinculacion('vincular_modal:valorant')).toBe(false);
  });
});

// ── Builders del panel público ────────────────────────────────────────────────

describe('builders del panel', () => {
  it('el embed lleva borde de color y el FAQ breve (límite, eliminar, actualizar)', () => {
    const json = buildPanelVinculacionEmbed().toJSON();
    expect(json.color).toBe(0x5865f2); // COLORS.brand
    const descripcion = String(json.description ?? '');
    expect(descripcion).toContain('3 slots');
    expect(descripcion).toContain('LoL Principal');
    expect(descripcion).toContain('LoL Secundaria');
    expect(descripcion).toContain('VALORANT');
    expect(descripcion).toContain('Ver cuentas');
    expect(descripcion).toContain('Actualizar datos');
    expect(descripcion).toContain('5 minutos');
  });

  it('la fila de botones tiene los tres customId y etiquetas del panel', () => {
    const filas = buildPanelVinculacionButtons();
    expect(filas).toHaveLength(1);
    const botones = filas[0]!.toJSON().components as Array<Record<string, unknown>>;
    expect(botones.map((boton) => boton.custom_id)).toEqual([
      PANEL_VINCULAR_BOTON,
      PANEL_VINCULAR_VER_BOTON,
      PANEL_VINCULAR_ACTUALIZAR_BOTON,
    ]);
    expect(botones.map((boton) => boton.label)).toEqual([
      'Vincular cuenta',
      'Ver cuentas',
      'Actualizar datos',
    ]);
  });

  it('el selector de slot ofrece los tres slots en orden canónico', () => {
    const json = buildSlotSelectorRow().toJSON();
    const menu = (json.components as Array<Record<string, unknown>>)[0]!;
    expect(menu.custom_id).toBe(PANEL_VINCULAR_SLOT_SELECT);
    const opciones = menu.options as Array<Record<string, unknown>>;
    expect(opciones.map((opcion) => opcion.value)).toEqual([...SLOTS_VINCULACION]);
    expect(opciones.map((opcion) => opcion.label)).toEqual([
      'LoL Principal',
      'LoL Secundaria',
      'VALORANT',
    ]);
  });

  it('`Lo entiendo` nace deshabilitado y se habilita con el slot elegido', () => {
    expect(buildEntiendoButton(null).toJSON()).toMatchObject({
      custom_id: 'panelvinc_entiendo',
      disabled: true,
    });
    const habilitado = buildEntiendoButton('valorant').toJSON();
    expect(habilitado.custom_id).toBe('panelvinc_entiendo:valorant');
    // discord.js omite `disabled` cuando es false (el botón nace habilitado).
    expect(habilitado.disabled).toBeFalsy();
  });

  it('el modal usa panelvinc_modal:<slot> y el campo riot_id con placeholder de ejemplo', () => {
    const json = buildPanelVinculacionModal('lol_secundaria').toJSON();
    expect(json.custom_id).toBe(`${PANEL_MODAL_PREFIX}lol_secundaria`);
    const input = (json.components as Array<Record<string, unknown>>)[0]!
      .components as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({
      custom_id: 'riot_id',
      label: 'Pega tu Riot ID (Nombre#TAG)',
      placeholder: 'Faker#KR1',
      required: true,
    });
  });
});

// ── Lectura del estado de vinculación ─────────────────────────────────────────

describe('slotsDeCuenta / riotId* (estado de vinculación)', () => {
  it('identifica los tres slots presentes', () => {
    const cuenta = cuentaFake({
      valorantRiotId: 'OtroNick#LA1',
      lolSecondaryPuuid: 'pu2',
      lolSecondaryGameName: 'Secu',
      lolSecondaryTagLine: 'EUW1',
    });
    expect(riotIdPrincipal(cuenta)).toBe('Faker#KR1');
    expect(riotIdSecundaria(cuenta)).toBe('Secu#EUW1');
    expect(riotIdValorant(cuenta)).toBe('OtroNick#LA1');
    expect(slotsDeCuenta(cuenta).map((slot) => slot.slot)).toEqual([
      'lol_principal',
      'lol_secundaria',
      'valorant',
    ]);
  });

  it('el fallback de VALORANT (juego: ambos) muestra la cuenta principal', () => {
    const cuenta = cuentaFake({ valorantEnabled: true });
    expect(riotIdValorant(cuenta)).toBe('Faker#KR1');
    const slots = slotsDeCuenta(cuenta);
    expect(slots).toHaveLength(2);
    expect(slots[1]).toMatchObject({ slot: 'valorant', fallbackPrincipal: true });
  });

  it('una fila solo-VALORANT expone únicamente el slot de VALORANT', () => {
    const cuenta = cuentaFake({
      puuid: null,
      gameName: null,
      tagLine: null,
      valorantRiotId: 'SoloVal#LA1',
      valorantEnabled: true,
    });
    expect(riotIdPrincipal(cuenta)).toBeNull();
    expect(slotsDeCuenta(cuenta).map((slot) => slot.slot)).toEqual(['valorant']);
  });
});

// ── Manejadores del flujo (botones → selectores → modal) ──────────────────────

describe('manejadores del panel de vinculación', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('`Vincular cuenta` responde efímero con selector de slot + Lo entiendo deshabilitado', async () => {
    const { interaccion, reply } = crearInteraccionBoton(PANEL_VINCULAR_BOTON);
    await manejarBotonPanelVinculacion(interaccion, contextoFake({}));
    expect(reply).toHaveBeenCalledTimes(1);
    const payload = reply.mock.calls[0]?.[0] as {
      flags: MessageFlags;
      components: Array<{ toJSON(): { components: Array<Record<string, unknown>> } }>;
      allowedMentions: { parse: [] };
    };
    expect(payload.flags).toBe(MessageFlags.Ephemeral);
    expect(payload.allowedMentions).toEqual({ parse: [] });
    // Fila 1: selector de slot; fila 2: botón Lo entiendo deshabilitado.
    const filas = payload.components.map((fila) => fila.toJSON());
    expect(filas[0]!.components[0]).toMatchObject({ custom_id: PANEL_VINCULAR_SLOT_SELECT });
    expect(filas[1]!.components[0]).toMatchObject({
      custom_id: 'panelvinc_entiendo',
      disabled: true,
    });
    expect(contenidoDe(reply.mock.calls[0])).toContain('account.riotgames.com');
  });

  it('el selector de slot actualiza el mensaje con Lo entiendo habilitado para el slot', async () => {
    const { interaccion, update } = crearInteraccionSelect(PANEL_VINCULAR_SLOT_SELECT, [
      'valorant',
    ]);
    await manejarSelectPanelVinculacion(interaccion, contextoFake({}));
    expect(update).toHaveBeenCalledTimes(1);
    const payload = update.mock.calls[0]?.[0] as {
      components: Array<{ toJSON(): { components: Array<Record<string, unknown>> } }>;
    };
    const boton = payload.components[0]!.toJSON().components[0]!;
    expect(boton.custom_id).toBe(`${PANEL_ENTIENDOS_PREFIX}valorant`);
    expect(boton.disabled).toBeFalsy();
    expect(String((update.mock.calls[0]?.[0] as { content?: string }).content)).toContain(
      'VALORANT',
    );
  });

  it('`Lo entiendo` abre el modal del slot elegido (showModal)', async () => {
    const { interaccion, showModal, reply } = crearInteraccionBoton(
      `${PANEL_ENTIENDOS_PREFIX}lol_secundaria`,
    );
    await manejarBotonPanelVinculacion(interaccion, contextoFake({}));
    expect(showModal).toHaveBeenCalledTimes(1);
    const modal = showModal.mock.calls[0]?.[0] as { toJSON(): { custom_id: string } };
    expect(modal.toJSON().custom_id).toBe(`${PANEL_MODAL_PREFIX}lol_secundaria`);
    expect(reply).not.toHaveBeenCalled();
  });

  it('`Ver cuentas` responde efímero con las cuentas y el menú de desvinculación', async () => {
    const cuenta = cuentaFake({
      valorantRiotId: 'OtroNick#LA1',
      lolSecondaryPuuid: 'pu2',
      lolSecondaryGameName: 'Secu',
      lolSecondaryTagLine: 'EUW1',
    });
    const findLinkedAccount = vi.fn().mockResolvedValue(cuenta);
    const { interaccion, reply } = crearInteraccionBoton(PANEL_VINCULAR_VER_BOTON);
    await manejarBotonPanelVinculacion(interaccion, contextoFake({ findLinkedAccount }));
    expect(reply).toHaveBeenCalledTimes(1);
    const payload = reply.mock.calls[0]?.[0] as {
      flags: MessageFlags;
      components: Array<{ toJSON(): { components: Array<Record<string, unknown>> } }>;
    };
    expect(payload.flags).toBe(MessageFlags.Ephemeral);
    const menu = payload.components[0]!.toJSON().components[0]!;
    expect(menu.custom_id).toBe(PANEL_VINCULAR_DESVINCULAR_SELECT);
    const opciones = menu.options as Array<Record<string, unknown>>;
    expect(opciones.map((opcion) => opcion.value)).toEqual([
      'lol_principal',
      'lol_secundaria',
      'valorant',
    ]);
    expect(contenidoDe(reply.mock.calls[0])).toContain('Faker#KR1');
  });

  it('`Ver cuentas` sin vínculo explica cómo vincular (sin menú)', async () => {
    const findLinkedAccount = vi.fn().mockResolvedValue(null);
    const { interaccion, reply } = crearInteraccionBoton(PANEL_VINCULAR_VER_BOTON);
    await manejarBotonPanelVinculacion(interaccion, contextoFake({ findLinkedAccount }));
    expect(reply).toHaveBeenCalledTimes(1);
    const payload = reply.mock.calls[0]?.[0] as { components?: unknown[] };
    expect(payload.components).toBeUndefined();
    expect(contenidoDe(reply.mock.calls[0])).toContain('vinculada');
  });

  it('el menú de desvinculación quita UN slot (LoL principal promueve la secundaria)', async () => {
    const unlinkLolPrimary = vi.fn().mockResolvedValue(
      cuentaFake({
        lolSecondaryPuuid: 'pu2',
        lolSecondaryGameName: 'Secu',
        lolSecondaryTagLine: 'EUW1',
      }),
    );
    // Estado RESTANTE tras la promoción: la secundaria pasó a principal.
    const findLinkedAccount = vi.fn().mockResolvedValue(
      cuentaFake({
        puuid: 'pu2',
        gameName: 'Secu',
        tagLine: 'EUW1',
        valorantRiotId: 'OtroNick#LA1',
        valorantEnabled: true,
      }),
    );
    const { interaccion, update, reply } = crearInteraccionSelect(
      PANEL_VINCULAR_DESVINCULAR_SELECT,
      ['lol_principal'],
    );
    await manejarSelectPanelVinculacion(
      interaccion,
      contextoFake({ unlinkLolPrimary, findLinkedAccount }),
    );
    expect(unlinkLolPrimary).toHaveBeenCalledWith('u1');
    expect(reply).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    const contenido = String((update.mock.calls[0]?.[0] as { content?: string }).content);
    expect(contenido).toContain('LoL Principal');
    expect(contenido).toContain('Secu#EUW1');
    expect(contenido).toContain('pasó a ser tu **LoL Principal**');
    // Quedan dos slots: el menú se actualiza con las opciones restantes.
    const payload = update.mock.calls[0]?.[0] as {
      components: Array<{ toJSON(): { components: Array<Record<string, unknown>> } }>;
    };
    const opciones = payload.components[0]!.toJSON().components[0]!.options as Array<
      Record<string, unknown>
    >;
    expect(opciones.map((opcion) => opcion.value)).toEqual(['lol_principal', 'valorant']);
  });

  it('el menú de desvinculación usa unlinkValorantSecondary para el slot VALORANT', async () => {
    const unlinkValorantSecondary = vi.fn().mockResolvedValue(cuentaFake());
    const findLinkedAccount = vi.fn().mockResolvedValue(cuentaFake());
    const { interaccion, update } = crearInteraccionSelect(
      PANEL_VINCULAR_DESVINCULAR_SELECT,
      ['valorant'],
    );
    await manejarSelectPanelVinculacion(
      interaccion,
      contextoFake({ unlinkValorantSecondary, findLinkedAccount }),
    );
    expect(unlinkValorantSecondary).toHaveBeenCalledWith('u1');
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('el menú de desvinculación usa unlinkLolSecondary para el slot LoL Secundaria', async () => {
    const unlinkLolSecondary = vi.fn().mockResolvedValue(
      cuentaFake({
        lolSecondaryPuuid: 'pu2',
        lolSecondaryGameName: 'Secu',
        lolSecondaryTagLine: 'EUW1',
      }),
    );
    const findLinkedAccount = vi.fn().mockResolvedValue(cuentaFake());
    const { interaccion, update } = crearInteraccionSelect(
      PANEL_VINCULAR_DESVINCULAR_SELECT,
      ['lol_secundaria'],
    );
    await manejarSelectPanelVinculacion(
      interaccion,
      contextoFake({ unlinkLolSecondary, findLinkedAccount }),
    );
    expect(unlinkLolSecondary).toHaveBeenCalledWith('u1');
    expect(update).toHaveBeenCalledTimes(1);
    const contenido = String((update.mock.calls[0]?.[0] as { content?: string }).content);
    expect(contenido).toContain('LoL Secundaria');
  });

  it('Riot ID inválido en el modal: responde el error y no toca AccountService', async () => {
    const linkAccount = vi.fn();
    const { interaccion, reply, deferReply } = crearInteraccionModal(
      `${PANEL_MODAL_PREFIX}lol_principal`,
      'no-es-un-riot-id',
    );
    await manejarModalPanelVinculacion(interaccion, contextoFake({ linkAccount }));
    expect(reply).toHaveBeenCalledTimes(1);
    expect(contenidoDe(reply.mock.calls[0])).toContain('no es válido');
    expect(deferReply).not.toHaveBeenCalled();
    expect(linkAccount).not.toHaveBeenCalled();
  });

  it('modal lol_principal: usa linkAccount con clearValorantSecondary false', async () => {
    const linkAccount = vi.fn().mockResolvedValue({
      user: { gameName: 'Faker', tagLine: 'KR1' },
    });
    const findLinkedAccount = vi.fn().mockResolvedValue(cuentaFake());
    const { interaccion, deferReply, editReply } = crearInteraccionModal(
      `${PANEL_MODAL_PREFIX}lol_principal`,
      'Faker#KR1',
    );
    await manejarModalPanelVinculacion(
      interaccion,
      contextoFake({ linkAccount, findLinkedAccount }),
    );
    expect(linkAccount).toHaveBeenCalledWith('u1', 'Faker#KR1', 'u1', {
      clearValorantSecondary: false,
    });
    expect(deferReply).toHaveBeenCalledTimes(1);
    const contenido = contenidoDe(editReply.mock.calls[0]);
    expect(contenido).toContain('LoL Principal');
    expect(contenido).toContain('Faker#KR1');
  });

  it('modal lol_secundaria: usa linkLolSecondary (slot independiente)', async () => {
    const linkLolSecondary = vi.fn().mockResolvedValue({ account: cuentaFake() });
    const { interaccion, editReply } = crearInteraccionModal(
      `${PANEL_MODAL_PREFIX}lol_secundaria`,
      'Secu#EUW1',
    );
    await manejarModalPanelVinculacion(
      interaccion,
      contextoFake({ linkLolSecondary }),
    );
    expect(linkLolSecondary).toHaveBeenCalledWith('u1', 'Secu#EUW1', 'u1');
    expect(contenidoDe(editReply.mock.calls[0])).toContain('Secundaria');
  });

  it('modal valorant: usa linkValorantSecondary (cuenta independiente)', async () => {
    const linkValorantSecondary = vi.fn().mockResolvedValue(
      cuentaFake({
        puuid: null,
        gameName: null,
        tagLine: null,
        valorantRiotId: 'SoloVal#LA1',
        valorantEnabled: true,
      }),
    );
    const { interaccion, editReply } = crearInteraccionModal(
      `${PANEL_MODAL_PREFIX}valorant`,
      'SoloVal#LA1',
    );
    await manejarModalPanelVinculacion(
      interaccion,
      contextoFake({ linkValorantSecondary }),
    );
    expect(linkValorantSecondary).toHaveBeenCalledWith('u1', 'SoloVal#LA1', 'u1');
    const contenido = contenidoDe(editReply.mock.calls[0]);
    expect(contenido).toContain('VALORANT');
    expect(contenido).toContain('SoloVal#LA1');
  });
});

// ── Actualizar datos: sincronización manual + cooldown anti-spam ──────────────

describe('Actualizar datos (cooldown anti-spam)', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('calcula el cooldown restante a partir de la última actualización', () => {
    const ahora = 1_000_000;
    expect(cooldownActualizacionRestanteMs('usuario-nuevo', ahora)).toBe(0);
  });

  it('la primera pulsación sincroniza (LoL + VALORANT) y la segunda cae en cooldown', async () => {
    const { syncUserRoles } = await import('../src/services/roleSyncService.js');
    const { syncValorantUserRoles } = await import(
      '../src/services/valorant/valorantRoleService.js'
    );
    vi.mocked(syncUserRoles).mockResolvedValue({
      ok: true,
      rankRole: 'Oro',
      lineRole: 'Main Mid',
      championRole: 'Main Yasuo',
    });
    vi.mocked(syncValorantUserRoles).mockResolvedValue({
      ok: true,
      rankRole: 'Valorant Platino',
      agentRole: 'Agente Jett',
    });

    const T0 = 2_000_000;
    const reloj = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const cuenta = cuentaFake({ valorantRiotId: 'OtroNick#LA1', valorantEnabled: true });
    const findLinkedAccount = vi.fn().mockResolvedValue(cuenta);
    const context = contextoFake({ findLinkedAccount });

    // Primera pulsación: sincroniza y responde con el resumen.
    const primera = crearInteraccionBoton(PANEL_VINCULAR_ACTUALIZAR_BOTON, 'cd-1');
    await manejarBotonPanelVinculacion(primera.interaccion, context);
    expect(primera.deferReply).toHaveBeenCalledTimes(1);
    expect(syncUserRoles).toHaveBeenCalledWith(context, 'cd-1');
    expect(syncValorantUserRoles).toHaveBeenCalledWith(
      context,
      'cd-1',
      'actualización manual vía panel de vinculación',
      { force: true },
    );
    const resumen = contenidoDe(primera.editReply.mock.calls[0]);
    expect(resumen).toContain('Oro');
    expect(resumen).toContain('Valorant Platino');
    expect(resumen).toContain('Agente Jett');

    // Segunda pulsación dentro del cooldown: respuesta efímera de espera.
    reloj.mockReturnValue(T0 + 60_000);
    const segunda = crearInteraccionBoton(PANEL_VINCULAR_ACTUALIZAR_BOTON, 'cd-1');
    await manejarBotonPanelVinculacion(segunda.interaccion, context);
    expect(segunda.reply).toHaveBeenCalledTimes(1);
    expect(segunda.deferReply).not.toHaveBeenCalled();
    const espera = contenidoDe(segunda.reply.mock.calls[0]);
    expect(espera).toContain('4m');
    expect(cooldownActualizacionRestanteMs('cd-1', T0 + 60_000)).toBe(
      COOLDOWN_ACTUALIZACION_MS - 60_000,
    );

    // Tras expirar el cooldown (5 minutos) vuelve a sincronizar.
    reloj.mockReturnValue(T0 + COOLDOWN_ACTUALIZACION_MS + 1);
    const tercera = crearInteraccionBoton(PANEL_VINCULAR_ACTUALIZAR_BOTON, 'cd-1');
    await manejarBotonPanelVinculacion(tercera.interaccion, context);
    expect(tercera.deferReply).toHaveBeenCalledTimes(1);
    expect(syncUserRoles).toHaveBeenCalledTimes(2);
  });

  it('sin cuentas vinculadas explica que no hay nada que actualizar', async () => {
    const findLinkedAccount = vi.fn().mockResolvedValue(null);
    const { interaccion, deferReply, editReply } = crearInteraccionBoton(
      PANEL_VINCULAR_ACTUALIZAR_BOTON,
      'cd-sin-cuenta',
    );
    await manejarBotonPanelVinculacion(interaccion, contextoFake({ findLinkedAccount }));
    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(contenidoDe(editReply.mock.calls[0])).toContain('vinculada');
  });
});

// ── Registro del comando (retirado del registro público) ────────────────────

describe('/publicar-panel-vinculacion (registro público)', () => {
  it('ya NO está registrado: el panel se publica desde /admin (web)', () => {
    // El comando administrativo se retiró de `commands/index.ts` para mantener
    // la barra `/` de Discord limpia; la publicación equivalente vive en el
    // panel web (`/api/admin/discord/actions` → `publicar_panel_vinculacion`).
    expect(commandCollection.get('publicar-panel-vinculacion')).toBeUndefined();
  });

  it('los builders del panel siguen exportados para la acción web', () => {
    // La acción `publicar_panel_vinculacion` del panel web reutiliza EXACTAMENTE
    // estos builders: si cambian, el panel web debe seguir publicando el mismo
    // embed + botones.
    const embed = buildPanelVinculacionEmbed().toJSON();
    expect(embed.title).toContain('Vincula tus cuentas');
    expect(buildPanelVinculacionButtons()).toHaveLength(1);
  });
});
