import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type InteractionReplyOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { LinkedAccount } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { NoLoLSummonerError, toUserMessage } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { ensureVerifiedRole } from '../utils/roles.js';
import { escapeMarkdown, parseRiotId } from '../utils/text.js';
import { sendLinkConfirmationDm } from './linkNotificationService.js';
import { syncUserRoles, syncUserRolesAsync } from './roleSyncService.js';
import {
  syncValorantRolesAsync,
  syncValorantUserRoles,
} from './valorant/valorantRoleService.js';

/**
 * Panel interactivo de vinculación (estilo HeimerBot) publicado por
 * `/publicar-panel-vinculacion` (solo admins). El panel vive en UN mensaje con
 * tres botones — **Vincular cuenta**, **Ver cuentas** y **Actualizar datos** —
 * y todo el flujo posterior es efímero (solo lo ve quien pulsó):
 *
 * 1. **Vincular cuenta** → respuesta efímera con el selector de slot
 *    (`LoL Principal` / `LoL Secundaria` / `VALORANT`), el enlace de ayuda a
 *    `account.riotgames.com` y el botón `Lo entiendo` (deshabilitado hasta
 *    elegir slot). Al elegir slot el mensaje se actualiza con el botón
 *    habilitado; al pulsarlo se abre un `ModalBuilder` con el campo
 *    `Pega tu Riot ID (Nombre#TAG)` y se reutiliza EXACTAMENTE la misma
 *    lógica de validación/guardado por slot que `/vincular`
 *    (`AccountService.linkAccount` / `linkLolSecondary` /
 *    `linkValorantSecondary`).
 * 2. **Ver cuentas** → respuesta efímera con las cuentas vinculadas y un
 *    `StringSelectMenu` para desvincular UN slot específico sin borrar los
 *    demás (`AccountService.unlinkLolPrimary` / `unlinkLolSecondary` /
 *    `unlinkValorantSecondary`).
 * 3. **Actualizar datos** → sincronización manual de rango/rol/agente
 *    (`syncUserRoles` + `syncValorantUserRoles` con `force`) con cooldown
 *    anti-spam de 5 minutos por usuario y feedback efímero.
 *
 * NINGÚN manejador lanza: los errores se responden al usuario con
 * `toUserMessage` y quedan en logs. Toda publicación del panel lleva
 * `allowedMentions: { parse: [] }` (sin @everyone/@here ni pings).
 */

// ── Slots de vinculación ──────────────────────────────────────────────────────

/** Slots de vinculación del panel (mismos que las opciones `juego` de /vincular). */
export type SlotVinculacion = 'lol_principal' | 'lol_secundaria' | 'valorant';

/** Orden canónico de los slots (el selector los muestra en este orden). */
export const SLOTS_VINCULACION: readonly SlotVinculacion[] = [
  'lol_principal',
  'lol_secundaria',
  'valorant',
];

/** Metadatos de presentación por slot (selector, modal y notas de estado). */
const SLOT_META: Record<
  SlotVinculacion,
  { etiqueta: string; emoji: string; modalTitulo: string; descripcion: string }
> = {
  lol_principal: {
    etiqueta: 'LoL Principal',
    emoji: '🎮',
    modalTitulo: 'Vincular LoL (Principal)',
    descripcion: 'Tu cuenta principal de League of Legends (reportes y roles).',
  },
  lol_secundaria: {
    etiqueta: 'LoL Secundaria',
    emoji: '🎮',
    modalTitulo: 'Vincular LoL (Secundaria)',
    descripcion: 'Una segunda cuenta de League of Legends (slot independiente).',
  },
  valorant: {
    etiqueta: 'VALORANT',
    emoji: '🎯',
    modalTitulo: 'Vincular VALORANT',
    descripcion: 'Tu cuenta de VALORANT (independiente de LoL).',
  },
};

// ── customId del panel ────────────────────────────────────────────────────────

export const PANEL_VINCULAR_BOTON = 'panelvinc_vincular';
export const PANEL_VINCULAR_VER_BOTON = 'panelvinc_ver';
export const PANEL_VINCULAR_ACTUALIZAR_BOTON = 'panelvinc_actualizar';
export const PANEL_VINCULAR_SLOT_SELECT = 'panelvinc_slot';
export const PANEL_VINCULAR_DESVINCULAR_SELECT = 'panelvinc_desvincular';

/** Prefijo del botón `Lo entiendo` (`panelvinc_entiendo:<slot>`). */
export const PANEL_ENTIENDOS_PREFIX = 'panelvinc_entiendo:';
/** Prefijo del modal de Riot ID (`panelvinc_modal:<slot>`). */
export const PANEL_MODAL_PREFIX = 'panelvinc_modal:';

/** Cooldown anti-spam de `Actualizar datos` (5 minutos por usuario). */
export const COOLDOWN_ACTUALIZACION_MS = 5 * 60 * 1000;

/** Última actualización manual por usuario (ms epoch); sobrevive en memoria. */
const ultimasActualizaciones = new Map<string, number>();

/** Extrae el slot de un customId del panel; null si el prefijo/slot no son válidos. */
export function parsearSlotPanel(customId: string): SlotVinculacion | null {
  const prefijo = customId.startsWith(PANEL_ENTIENDOS_PREFIX)
    ? PANEL_ENTIENDOS_PREFIX
    : customId.startsWith(PANEL_MODAL_PREFIX)
      ? PANEL_MODAL_PREFIX
      : null;
  if (prefijo === null) return null;
  const slot = customId.slice(prefijo.length);
  return (SLOTS_VINCULACION as readonly string[]).includes(slot)
    ? (slot as SlotVinculacion)
    : null;
}

/** True si el customId es un botón del panel (los 3 principales o `Lo entiendo`). */
export function esBotonPanelVinculacion(customId: string): boolean {
  return (
    customId === PANEL_VINCULAR_BOTON ||
    customId === PANEL_VINCULAR_VER_BOTON ||
    customId === PANEL_VINCULAR_ACTUALIZAR_BOTON ||
    (customId.startsWith(PANEL_ENTIENDOS_PREFIX) && parsearSlotPanel(customId) !== null)
  );
}

/** True si el customId es un selector del panel (slot o desvinculación). */
export function esSelectPanelVinculacion(customId: string): boolean {
  return (
    customId === PANEL_VINCULAR_SLOT_SELECT ||
    customId === PANEL_VINCULAR_DESVINCULAR_SELECT
  );
}

/** True si el customId es el modal de Riot ID del panel (`panelvinc_modal:<slot>`). */
export function esModalPanelVinculacion(customId: string): boolean {
  return customId.startsWith(PANEL_MODAL_PREFIX) && parsearSlotPanel(customId) !== null;
}

// ── Builders del panel público ────────────────────────────────────────────────

/** Embed del panel: borde de color, FAQ breve y guía de uso. */
export function buildPanelVinculacionEmbed(): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('🔗 Vincula tus cuentas de Riot')
    .setDescription(
      [
        'Conecta tu **Riot ID** (`Nombre#TAG`) para recibir reportes automáticos de partidas, roles de rango/main y tu carta de perfil.',
        '',
        '**❓ Preguntas frecuentes**',
        '',
        '**¿Cuántas cuentas puedo vincular?**',
        'Hasta **3 slots** por miembro: `LoL Principal`, `LoL Secundaria` y `VALORANT` (una cuenta por slot; la misma Riot ID no puede ocupar los dos slots de LoL).',
        '',
        '**¿Cómo elimino una cuenta?**',
        'Pulsa **Ver cuentas** y elige en el menú el slot que quieres desvincular (los demás quedan intactos). También puedes usar `/desvincular`.',
        '',
        '**¿Cómo fuerzo una actualización de mis datos?**',
        'Pulsa **Actualizar datos** para re-sincronizar rango, main y agente (cooldown anti-spam de 5 minutos entre actualizaciones).',
      ].join('\n'),
    )
    .setFooter({ text: 'LOLSITO • vinculación segura vía Riot' })
    .setTimestamp(new Date());
}

/** Fila con los tres botones del panel: Vincular cuenta / Ver cuentas / Actualizar datos. */
export function buildPanelVinculacionButtons(): ActionRowBuilder<ButtonBuilder>[] {
  const fila = new ActionRowBuilder<ButtonBuilder>();
  fila.addComponents(
    new ButtonBuilder()
      .setCustomId(PANEL_VINCULAR_BOTON)
      .setLabel('Vincular cuenta')
      .setEmoji('🔗')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(PANEL_VINCULAR_VER_BOTON)
      .setLabel('Ver cuentas')
      .setEmoji('📋')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(PANEL_VINCULAR_ACTUALIZAR_BOTON)
      .setLabel('Actualizar datos')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Success),
  );
  return [fila];
}

/** Fila con el selector de slot del paso 1 (LoL Principal / LoL Secundaria / VALORANT). */
export function buildSlotSelectorRow(): ActionRowBuilder<StringSelectMenuBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(PANEL_VINCULAR_SLOT_SELECT)
    .setPlaceholder('Elige el slot a vincular')
    .addOptions(
      ...SLOTS_VINCULACION.map((slot) => {
        const meta = SLOT_META[slot];
        return new StringSelectMenuOptionBuilder()
          .setLabel(meta.etiqueta)
          .setValue(slot)
          .setDescription(meta.descripcion)
          .setEmoji(meta.emoji);
      }),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

/**
 * Botón `Lo entiendo` del paso 1: con `slot` ya elegido queda habilitado
 * (`panelvinc_entiendo:<slot>`); sin slot todavía se publica deshabilitado
 * (`panelvinc_entiendo`) hasta que el selector registre la elección.
 */
export function buildEntiendoButton(slot: SlotVinculacion | null): ButtonBuilder {
  const boton = new ButtonBuilder()
    .setCustomId(slot === null ? 'panelvinc_entiendo' : `${PANEL_ENTIENDOS_PREFIX}${slot}`)
    .setLabel('Lo entiendo')
    .setEmoji('✅')
    .setStyle(ButtonStyle.Success);
  if (slot === null) boton.setDisabled(true);
  return boton;
}

/** Modal del paso 2: campo `Pega tu Riot ID (Nombre#TAG)` con placeholder de ejemplo. */
export function buildPanelVinculacionModal(slot: SlotVinculacion): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${PANEL_MODAL_PREFIX}${slot}`)
    .setTitle(SLOT_META[slot].modalTitulo);
  const riotId = new TextInputBuilder()
    .setCustomId('riot_id')
    .setLabel('Pega tu Riot ID (Nombre#TAG)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Faker#KR1')
    .setRequired(true)
    .setMaxLength(24);
  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(riotId));
  return modal;
}

// ── Estado de vinculación (lectura de `LinkedAccount`) ───────────────────────

/** Riot ID del LoL Principal (`Nombre#TAG`); null si el miembro no tiene ese slot. */
export function riotIdPrincipal(cuenta: LinkedAccount): string | null {
  if (cuenta.puuid === null || cuenta.gameName === null || cuenta.tagLine === null) {
    return null;
  }
  return `${cuenta.gameName}#${cuenta.tagLine}`;
}

/** Riot ID de la cuenta LoL Secundaria; null si no la tiene. */
export function riotIdSecundaria(cuenta: LinkedAccount): string | null {
  if (
    cuenta.lolSecondaryPuuid === null ||
    cuenta.lolSecondaryGameName === null ||
    cuenta.lolSecondaryTagLine === null
  ) {
    return null;
  }
  return `${cuenta.lolSecondaryGameName}#${cuenta.lolSecondaryTagLine}`;
}

/**
 * Riot ID efectivo del slot de VALORANT: la cuenta propia (`valorant_riot_id`)
 * o, cuando el poller usa el fallback (`valorant_enabled = TRUE` sin cuenta
 * propia), la misma cuenta del LoL Principal. Null si no hay VALORANT.
 */
export function riotIdValorant(cuenta: LinkedAccount): string | null {
  if (cuenta.valorantRiotId !== null) return cuenta.valorantRiotId;
  if (cuenta.valorantEnabled === true) return riotIdPrincipal(cuenta);
  return null;
}

/** Un slot vinculado con su Riot ID visible (para `Ver cuentas` y su menú). */
export interface SlotVinculado {
  slot: SlotVinculacion;
  riotId: string;
  /** true = el slot de VALORANT usa la misma cuenta que el LoL Principal. */
  fallbackPrincipal: boolean;
}

/** Slots actualmente vinculados del miembro (en orden canónico). */
export function slotsDeCuenta(cuenta: LinkedAccount): SlotVinculado[] {
  const slots: SlotVinculado[] = [];
  const principal = riotIdPrincipal(cuenta);
  if (principal !== null) slots.push({ slot: 'lol_principal', riotId: principal, fallbackPrincipal: false });
  const secundaria = riotIdSecundaria(cuenta);
  if (secundaria !== null) {
    slots.push({ slot: 'lol_secundaria', riotId: secundaria, fallbackPrincipal: false });
  }
  if (cuenta.valorantRiotId !== null) {
    slots.push({ slot: 'valorant', riotId: cuenta.valorantRiotId, fallbackPrincipal: false });
  } else if (cuenta.valorantEnabled === true && principal !== null) {
    slots.push({ slot: 'valorant', riotId: principal, fallbackPrincipal: true });
  }
  return slots;
}

/** Líneas `🎮/🎯 Slot: Riot ID` del estado de vinculación (Riot IDs escapadas). */
function lineasEstado(cuenta: LinkedAccount): string[] {
  return slotsDeCuenta(cuenta).map(({ slot, riotId, fallbackPrincipal }) => {
    const meta = SLOT_META[slot];
    const nota = fallbackPrincipal ? ' (misma cuenta que tu LoL Principal)' : '';
    return `${meta.emoji} ${meta.etiqueta}: **${escapeMarkdown(riotId)}**${nota}`;
  });
}

// ── Respuestas efímeras ───────────────────────────────────────────────────────

/** Responde SIEMPRE de forma efímera y sin parsear menciones (`parse: []`). */
async function responderEphemero(
  interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction,
  payload: { content?: string; components?: InteractionReplyOptions['components'] },
): Promise<void> {
  await interaction
    .reply({
      ...payload,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    })
    .catch(() => undefined);
}

// ── Paso 1: Vincular cuenta (selector de slot + Lo entiendo) ─────────────────

/** Contenido del paso 1: enlace de ayuda a account.riotgames.com + instrucciones. */
const PASO_1_TEXTO = [
  '🔗 **Vinculación en 2 pasos**',
  '',
  'Antes de vincular, revisa tus cuentas en [account.riotgames.com](https://account.riotgames.com): ahí ves tu **Riot ID** completo (`Nombre#TAG`).',
  '',
  '1️⃣ Elige el slot en el menú de abajo.',
  '2️⃣ Pulsa **Lo entiendo** y pega tu Riot ID en el formulario.',
  '',
  '❓ El FAQ del panel explica el límite de cuentas y cómo eliminarlas.',
].join('\n');

/** Botón `Vincular cuenta`: responde efímeramente con el paso 1 del flujo. */
async function manejarBotonVincular(interaction: ButtonInteraction): Promise<void> {
  await interaction.reply({
    content: PASO_1_TEXTO,
    components: [
      buildSlotSelectorRow(),
      new ActionRowBuilder<ButtonBuilder>().addComponents(buildEntiendoButton(null)),
    ],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

/**
 * Selector de slot del paso 1: registra la elección actualizando el mensaje
 * efímero con el botón `Lo entiendo` habilitado (`panelvinc_entiendo:<slot>`).
 */
export async function manejarSelectSlotPanel(
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  const slotValue = interaction.values[0];
  const slot =
    slotValue !== undefined &&
    (SLOTS_VINCULACION as readonly string[]).includes(slotValue)
      ? (slotValue as SlotVinculacion)
      : null;
  if (!slot) {
    await responderEphemero(interaction, {
      content: '❌ Slot desconocido; vuelve a pulsar **Vincular cuenta** en el panel.',
    });
    return;
  }
  const meta = SLOT_META[slot];
  await interaction
    .update({
      content: [
        `✅ Slot elegido: **${meta.etiqueta}** ${meta.emoji}`,
        '',
        'Recuerda tu Riot ID (`Nombre#TAG`) en [account.riotgames.com](https://account.riotgames.com). Pulsa **Lo entiendo** para abrir el formulario.',
      ].join('\n'),
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buildEntiendoButton(slot))],
    })
    .catch(() => undefined);
}

/** Botón `Lo entiendo`: abre el modal de Riot ID del slot elegido. */
async function manejarBotonEntiendo(interaction: ButtonInteraction): Promise<void> {
  const slot = parsearSlotPanel(interaction.customId);
  if (!slot) {
    await responderEphemero(interaction, {
      content: '❌ Botón de vinculación desconocido; vuelve a pulsar **Vincular cuenta** en el panel.',
    });
    return;
  }
  try {
    await interaction.showModal(buildPanelVinculacionModal(slot));
  } catch (error) {
    logger.warn('No se pudo abrir el modal del panel de vinculación', {
      customId: interaction.customId,
      error,
    });
    await responderEphemero(interaction, {
      content: `❌ No pude abrir el formulario de vinculación: ${toUserMessage(error)}`,
    });
  }
}

// ── Paso 2: modal de Riot ID (misma lógica de guardado que /vincular) ────────

/**
 * Envío del modal de Riot ID del panel: valida el formato (`parseRiotId`) y
 * vincula con la MISMA lógica de `AccountService` que `/vincular`, según el
 * slot:
 *
 * - `lol_principal` → `linkAccount` con `clearValorantSecondary: false`
 *   (conserva una cuenta de VALORANT aparte) + rol de verificado + roles de
 *   rango/main (fire-and-forget) + DM de confirmación.
 * - `lol_secundaria` → `linkLolSecondary` (slot independiente; no toca el
 *   LoL Principal ni VALORANT).
 * - `valorant` → `linkValorantSecondary` (cuenta independiente,
 *   `valorant_enabled = TRUE`) + roles de VALORANT (fire-and-forget).
 *
 * Nunca lanza: los errores se responden con `toUserMessage`.
 */
export async function manejarModalPanelVinculacion(
  interaction: ModalSubmitInteraction,
  context: BotContext,
): Promise<void> {
  const slot = parsearSlotPanel(interaction.customId);
  if (!slot) {
    await responderEphemero(interaction, {
      content: '❌ Formulario de vinculación desconocido; usa `/vincular` en el servidor.',
    });
    return;
  }

  const riotId = interaction.fields.getTextInputValue('riot_id').trim();
  try {
    parseRiotId(riotId); // Valida el formato `Nombre#TAG` (lanza InvalidRiotIdError).
  } catch {
    await responderEphemero(interaction, {
      content:
        '❌ Ese Riot ID no es válido. Envíamelo en el formato `Nombre#TAG` (por ejemplo: `Faker#KR1`).',
    });
    return;
  }

  // Los envíos de modal son efímeros por naturaleza; deferReply para el
  // guardado (AccountService consulta Riot y puede tardar).
  await interaction.deferReply();
  try {
    if (slot === 'valorant') {
      await vincularValorantPorPanel(interaction, context, riotId);
    } else if (slot === 'lol_secundaria') {
      await vincularLolSecundariaPorPanel(interaction, context, riotId);
    } else {
      await vincularLolPrincipalPorPanel(interaction, context, riotId);
    }
  } catch (error) {
    if (error instanceof NoLoLSummonerError && slot === 'lol_principal') {
      await interaction.editReply({
        content: `❌ ${toUserMessage(error)} Si solo juegas VALORANT, vincula el slot **VALORANT** desde el panel o usa \`/vincular\` con la opción \`juego: valorant\`.`,
      });
      return;
    }
    await interaction.editReply({
      content: `❌ No pude vincular tu cuenta. ${toUserMessage(error)}`,
    });
  }
}

/** Slot LoL Principal del panel: misma llamada que `/vincular ... juego: lol`. */
async function vincularLolPrincipalPorPanel(
  interaction: ModalSubmitInteraction,
  context: BotContext,
  riotId: string,
): Promise<void> {
  const resultado = await context.accounts.linkAccount(
    interaction.user.id,
    riotId,
    interaction.user.id,
    { clearValorantSecondary: false },
  );

  // Rol de verificado (si está configurado): mismo cierre que `/vincular`.
  let roleNote = '';
  const member = interaction.member;
  const roleId = context.config.verifiedRoleId;
  if (roleId && member instanceof GuildMember) {
    const assigned = await ensureVerifiedRole(
      member,
      roleId,
      'Cuenta de Riot vinculada vía panel de vinculación',
    );
    if (!assigned) {
      roleNote =
        '⚠️ Tu cuenta quedó vinculada, pero no pude asignarte el rol de verificado. Avisa a un administrador (revisa el permiso "Gestionar roles" y que el rol esté por debajo del rol más alto del bot).';
    }
  }

  // Roles automáticos de rango/main tras vincular (fire-and-forget, no bloquea).
  syncUserRolesAsync(context, interaction.user.id, 'vinculación vía panel de vinculación');

  const cuenta = await context.accounts.findLinkedAccount(interaction.user.id);
  const lineas = [
    `✅ ¡Vinculación exitosa! **${escapeMarkdown(resultado.user.gameName)}#${escapeMarkdown(resultado.user.tagLine)}** quedó vinculada al slot **LoL Principal** de tu usuario de Discord.`,
  ];
  if (cuenta) lineas.push('', '🎯 Estado de vinculación:', ...lineasEstado(cuenta));
  if (roleNote) lineas.push('', roleNote);
  await interaction.editReply({ content: lineas.join('\n') });

  // DM de confirmación con carta de perfil (best effort; una sola vez).
  void sendLinkConfirmationDm(context, interaction.user.id, interaction.user.id);

  logger.info('Cuenta de Riot vinculada vía panel de vinculación (LoL Principal)', {
    discordId: interaction.user.id,
    riotId: `${resultado.user.gameName}#${resultado.user.tagLine}`,
  });
}

/** Slot LoL Secundaria del panel: misma llamada que `/vincular ... juego: lol_secundaria`. */
async function vincularLolSecundariaPorPanel(
  interaction: ModalSubmitInteraction,
  context: BotContext,
  riotId: string,
): Promise<void> {
  const resultado = await context.accounts.linkLolSecondary(
    interaction.user.id,
    riotId,
    interaction.user.id,
  );
  const cuenta = resultado.account;
  const secundaria = riotIdSecundaria(cuenta) ?? riotId;
  const principal = riotIdPrincipal(cuenta);

  const lineas = [
    `✅ **LoL (Secundaria)**: **${escapeMarkdown(secundaria)}** quedó vinculada a tu usuario de Discord.${
      principal ? ' Tu LoL Principal y tu cuenta de VALORANT no se tocaron.' : ''
    }`,
  ];
  if (principal) {
    lineas.push('', '🎯 Estado de vinculación:', ...lineasEstado(cuenta));
  }
  lineas.push(
    '',
    '🎮 El poller de LoL ya también reporta las partidas de esta cuenta secundaria (cada cuenta tiene sus propios reportes).',
  );
  await interaction.editReply({ content: lineas.join('\n') });

  logger.info('Cuenta LoL secundaria vinculada vía panel de vinculación', {
    discordId: interaction.user.id,
    riotId: secundaria,
    tienePrincipal: principal !== null,
  });
}

/** Slot VALORANT del panel: misma llamada que `/vincular ... juego: valorant`. */
async function vincularValorantPorPanel(
  interaction: ModalSubmitInteraction,
  context: BotContext,
  riotId: string,
): Promise<void> {
  const cuenta = await context.accounts.linkValorantSecondary(
    interaction.user.id,
    riotId,
    interaction.user.id,
  );
  const valorantId = cuenta.valorantRiotId ?? riotId;
  const lineas = [
    `✅ Cuenta de VALORANT **${escapeMarkdown(valorantId)}** vinculada a tu usuario de Discord.`,
    '',
    '🎯 Tu cuenta quedó activa en el poller de VALORANT (reportes automáticos de partidas).',
    '🎮 Si también juegas League of Legends, vincula el slot **LoL Principal** desde el panel o usa `/vincular`.',
  ];
  await interaction.editReply({ content: lineas.join('\n') });

  // Roles automáticos de VALORANT (rango + agente): fire-and-forget con force.
  syncValorantRolesAsync(context, interaction.user.id, 'vinculación VALORANT vía panel');

  logger.info('Cuenta de VALORANT vinculada vía panel de vinculación', {
    discordId: interaction.user.id,
    valorantId,
  });
}

// ── Ver cuentas + desvinculación por slot ─────────────────────────────────────

/** Fila con el menú de desvinculación: una opción por slot actualmente vinculado. */
function buildDesvincularSelectRow(slots: SlotVinculado[]): ActionRowBuilder<StringSelectMenuBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(PANEL_VINCULAR_DESVINCULAR_SELECT)
    .setPlaceholder('Elige el slot a desvincular')
    .addOptions(
      ...slots.map(({ slot, riotId }) => {
        const meta = SLOT_META[slot];
        return new StringSelectMenuOptionBuilder()
          .setLabel(`${meta.etiqueta} — ${riotId}`)
          .setValue(slot)
          .setDescription(`Desvincular solo este slot (${meta.etiqueta}). Los demás quedan intactos.`)
          .setEmoji(meta.emoji);
      }),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

/** Contenido `Ver cuentas` a partir de la fila actual del miembro. */
function contenidoVerCuentas(cuenta: LinkedAccount): string {
  const slots = slotsDeCuenta(cuenta);
  if (slots.length === 0) {
    return 'No tienes ningún slot de cuenta vinculado. Pulsa **Vincular cuenta** en el panel o usa `/vincular`.';
  }
  return [
    '📋 **Tus cuentas vinculadas**',
    '',
    ...lineasEstado(cuenta),
    '',
    '¿Quieres quitar un slot? Eligelo en el menú: **solo se desvinculará ese slot**, los demás quedan intactos.',
  ].join('\n');
}

/** Botón `Ver cuentas`: responde efímeramente con las cuentas + menú de desvinculación. */
async function manejarBotonVerCuentas(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const cuenta = await context.accounts.findLinkedAccount(interaction.user.id);
  if (!cuenta || slotsDeCuenta(cuenta).length === 0) {
    await responderEphemero(interaction, {
      content: cuenta
        ? 'No tienes ningún slot de cuenta utilizable. Pulsa **Vincular cuenta** en el panel o usa `/vincular`.'
        : 'No tienes ninguna cuenta de Riot vinculada. Pulsa **Vincular cuenta** en el panel o usa `/vincular`.',
    });
    return;
  }
  await interaction.reply({
    content: contenidoVerCuentas(cuenta),
    components: [buildDesvincularSelectRow(slotsDeCuenta(cuenta))],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

/**
 * Menú de desvinculación del `Ver cuentas`: quita UN slot específico sin
 * borrar los demás (LoL Principal con promoción de la secundaria, LoL
 * Secundaria y VALORANT conservan el resto de la fila). Actualiza el mensaje
 * efímero con el estado restante.
 */
export async function manejarSelectDesvincularPanel(
  interaction: StringSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  const valor = interaction.values[0];
  const slot =
    valor !== undefined && (SLOTS_VINCULACION as readonly string[]).includes(valor)
      ? (valor as SlotVinculacion)
      : null;
  if (!slot) {
    await responderEphemero(interaction, {
      content: '❌ Slot desconocido; vuelve a pulsar **Ver cuentas** en el panel.',
    });
    return;
  }

  const meta = SLOT_META[slot];
  let desvinculado: LinkedAccount | null = null;
  try {
    if (slot === 'lol_principal') {
      desvinculado = await context.accounts.unlinkLolPrimary(interaction.user.id);
    } else if (slot === 'lol_secundaria') {
      desvinculado = await context.accounts.unlinkLolSecondary(interaction.user.id);
    } else {
      desvinculado = await context.accounts.unlinkValorantSecondary(interaction.user.id);
    }
  } catch (error) {
    logger.error('Falló la desvinculación por slot del panel', {
      userId: interaction.user.id,
      slot,
      error,
    });
    await responderEphemero(interaction, {
      content: `❌ No pude desvincular ese slot. ${toUserMessage(error)}`,
    });
    return;
  }

  if (!desvinculado) {
    await responderEphemero(interaction, {
      content: `❌ El slot **${meta.etiqueta}** ya no estaba vinculado. Pulsa **Ver cuentas** de nuevo para refrescar la lista.`,
    });
    return;
  }

  // Nota especial del slot principal: la LoL Secundaria (si existía) pasó a
  // ser el LoL Principal; avisar para que el cambio no sorprenda.
  const secundariaPromovida =
    slot === 'lol_principal' ? riotIdSecundaria(desvinculado) : null;

  const cuentaRestante = await context.accounts.findLinkedAccount(interaction.user.id);
  const slotsRestantes = cuentaRestante ? slotsDeCuenta(cuentaRestante) : [];
  const lineas = [
    `✅ Se desvinculó el slot **${meta.etiqueta}**. Los demás slots quedaron intactos.`,
  ];
  if (secundariaPromovida !== null) {
    lineas.push(
      `🎮 Tu cuenta LoL Secundaria **${escapeMarkdown(secundariaPromovida)}** pasó a ser tu **LoL Principal**.`,
    );
  }
  if (slotsRestantes.length > 0) {
    lineas.push('', '🎯 Estado de vinculación:', ...lineasEstado(cuentaRestante as LinkedAccount));
  } else {
    lineas.push('', 'Ya no tienes cuentas vinculadas. Pulsa **Vincular cuenta** en el panel cuando quieras.');
  }

  await interaction
    .update({
      content: lineas.join('\n'),
      components:
        slotsRestantes.length > 0
          ? [buildDesvincularSelectRow(slotsRestantes)]
          : [],
    })
    .catch(() => undefined);

  logger.info('Slot desvinculado vía panel de vinculación', {
    discordId: interaction.user.id,
    slot,
    quedanSlots: slotsRestantes.length,
  });
}

// ── Actualizar datos (sincronización manual con cooldown) ─────────────────────

/** Minutos y segundos restantes del cooldown de un usuario (0 = liberado). */
export function cooldownActualizacionRestanteMs(discordId: string, ahora: number): number {
  const ultima = ultimasActualizaciones.get(discordId);
  if (ultima === undefined) return 0;
  return Math.max(0, ultima + COOLDOWN_ACTUALIZACION_MS - ahora);
}

/** Formatea milisegundos restantes como `Xm Ys` para el feedback al usuario. */
function formatearCooldown(ms: number): string {
  const totalSegundos = Math.ceil(ms / 1000);
  const minutos = Math.floor(totalSegundos / 60);
  const segundos = totalSegundos % 60;
  if (minutos > 0) return `${minutos}m ${segundos}s`;
  return `${segundos}s`;
}

/**
 * Botón `Actualizar datos`: sincronización manual de rango/rol/agente del
 * ejecutor (LoL vía `syncUserRoles` y VALORANT vía `syncValorantUserRoles`
 * con `force`, ignorando el throttle del worker) con cooldown anti-spam de
 * 5 minutos por usuario. El feedback es efímero y ningún camino lanza.
 */
async function manejarBotonActualizarDatos(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const ahora = Date.now();
  const restante = cooldownActualizacionRestanteMs(interaction.user.id, ahora);
  if (restante > 0) {
    await responderEphemero(interaction, {
      content: `⏳ Ya actualizaste tus datos hace poco. Podrás volver a hacerlo en **${formatearCooldown(restante)}** (cooldown anti-spam de 5 minutos).`,
    });
    return;
  }
  ultimasActualizaciones.set(interaction.user.id, ahora);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const cuenta = await context.accounts.findLinkedAccount(interaction.user.id);
    if (!cuenta || slotsDeCuenta(cuenta).length === 0) {
      await interaction.editReply({
        content:
          'No tienes ninguna cuenta de Riot vinculada que actualizar. Pulsa **Vincular cuenta** en el panel o usa `/vincular`.',
      });
      return;
    }

    const lineas = ['🔄 **Datos actualizados**', ''];

    // LoL: rango + main/línea (solo si tiene el slot principal vinculado).
    if (riotIdPrincipal(cuenta) !== null) {
      const lol = await syncUserRoles(context, interaction.user.id);
      const detalles = [lol.rankRole, lol.lineRole, lol.championRole].filter(
        (valor): valor is string => valor !== null,
      );
      lineas.push(
        lol.ok
          ? `🎮 LoL: ${detalles.length > 0 ? detalles.join(' · ') : 'sin cambios detectados'}.`
          : `🎮 LoL: no se pudo sincronizar (${lol.note ?? 'error desconocido'}).`,
      );
    }

    // VALORANT: rango + agente más jugado (solo con opt-in o cuenta propia).
    if (riotIdValorant(cuenta) !== null) {
      const valorant = await syncValorantUserRoles(
        context,
        interaction.user.id,
        'actualización manual vía panel de vinculación',
        { force: true },
      );
      const detalles = [valorant.rankRole, valorant.agentRole].filter(
        (valor): valor is string => valor !== null,
      );
      lineas.push(
        valorant.ok
          ? `🎯 VALORANT: ${detalles.length > 0 ? detalles.join(' · ') : 'sin cambios detectados'}.`
          : `🎯 VALORANT: no se pudo sincronizar (${valorant.note ?? 'error desconocido'}).`,
      );
    }

    lineas.push('', '⏳ Podrás volver a actualizar tus datos en 5 minutos.');
    await interaction.editReply({ content: lineas.join('\n') });
  } catch (error) {
    logger.error('Falló la actualización manual de datos del panel', {
      userId: interaction.user.id,
      error,
    });
    await interaction.editReply({
      content: `❌ No pude actualizar tus datos. ${toUserMessage(error)}`,
    });
  }
}

// ── Despacho de botones del panel ─────────────────────────────────────────────

/**
 * Botón del panel de vinculación: despacha según el customId —
 * `Vincular cuenta` (paso 1 efímero), `Ver cuentas` (listado + menú),
 * `Actualizar datos` (sincronización con cooldown) y `Lo entiendo` (modal).
 * Nunca lanza: el router de `index.ts` además captura cualquier fallo.
 */
export async function manejarBotonPanelVinculacion(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  if (interaction.customId.startsWith(PANEL_ENTIENDOS_PREFIX)) {
    await manejarBotonEntiendo(interaction);
    return;
  }
  if (interaction.customId === PANEL_VINCULAR_BOTON) {
    await manejarBotonVincular(interaction);
    return;
  }
  if (interaction.customId === PANEL_VINCULAR_VER_BOTON) {
    await manejarBotonVerCuentas(interaction, context);
    return;
  }
  if (interaction.customId === PANEL_VINCULAR_ACTUALIZAR_BOTON) {
    await manejarBotonActualizarDatos(interaction, context);
  }
}

/**
 * Selectores del panel de vinculación: `panelvinc_slot` (paso 1: registra el
 * slot y habilita `Lo entiendo`) y `panelvinc_desvincular` (`Ver cuentas`:
 * desvincula un slot específico). Nunca lanza.
 */
export async function manejarSelectPanelVinculacion(
  interaction: StringSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  if (interaction.customId === PANEL_VINCULAR_SLOT_SELECT) {
    await manejarSelectSlotPanel(interaction);
    return;
  }
  if (interaction.customId === PANEL_VINCULAR_DESVINCULAR_SELECT) {
    await manejarSelectDesvincularPanel(interaction, context);
  }
}
