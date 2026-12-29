import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { BotContext } from '../types/bot.js';
import { NoLoLSummonerError, toUserMessage } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { ensureVerifiedRole } from '../utils/roles.js';
import { escapeMarkdown, parseRiotId } from '../utils/text.js';
import { sendLinkConfirmationDm } from './linkNotificationService.js';
import { syncUserRolesAsync } from './roleSyncService.js';
import { syncValorantRolesAsync } from './valorant/valorantRoleService.js';

/**
 * Vinculación INTERACTIVA por DM (botón → modal → `AccountService`): el DM de
 * bienvenida (`guildMemberAdd` → `sendLinkReminderDM`) y la invitación
 * personal de `/sin-vincular` llevan tres botones — **LoL**, **VALORANT** y
 * **Ambos** — y cada uno abre un modal para escribir el Riot ID, conectado a
 * EXACTAMENTE la misma lógica que la opción `juego` de `/vincular`:
 *
 * - `valorant`: `linkValorantSecondary` — cuenta de VALORANT independiente
 *   (`valorant_enabled = TRUE`, no toca la cuenta de LoL ni exige vínculo LoL
 *   previo).
 * - `ambos`: `linkAccount` con `clearValorantSecondary: true` — la misma
 *   cuenta rige para ambos juegos (`valorant_enabled = TRUE`).
 * - `lol`: `linkAccount` por defecto — cuenta principal de LoL (conserva una
 *   cuenta de VALORANT vinculada aparte).
 *
 * Tras vincular: rol de verificado (si está configurado), roles automáticos de
 * rango/main (fire-and-forget) y DM de confirmación con la carta de perfil —
 * el mismo cierre que la vinculación por texto en DM y `/vincular`. Ningún
 * manejador lanza: los errores se responden al usuario con `toUserMessage`.
 */

/** Juegos vinculables por DM (mismos valores que la opción `juego` de /vincular). */
export type VincularJuego = 'lol' | 'valorant' | 'ambos';

/** Prefijo de los botones de vinculación por DM (`vincular_juego:<juego>`). */
export const VINCULAR_BOTON_PREFIX = 'vincular_juego:';

/** Prefijo del modal de Riot ID (`vincular_modal:<juego>`). */
export const VINCULAR_MODAL_PREFIX = 'vincular_modal:';

/** Metadatos de presentación por juego (botón y modal). */
const JUEGO_META: Record<VincularJuego, { botonLabel: string; modalTitulo: string }> = {
  lol: { botonLabel: 'LoL', modalTitulo: 'Vincular League of Legends' },
  valorant: { botonLabel: 'VALORANT', modalTitulo: 'Vincular VALORANT' },
  ambos: { botonLabel: 'Ambos', modalTitulo: 'Vincular LoL y VALORANT' },
};

/** Orden de los botones en la fila del DM. */
const JUEGOS: readonly VincularJuego[] = ['lol', 'valorant', 'ambos'];

/**
 * Extrae el juego de un customId de botón o modal
 * (`vincular_juego:<juego>` / `vincular_modal:<juego>`); null si el prefijo o
 * el juego no son válidos.
 */
export function parseVincularJuego(customId: string): VincularJuego | null {
  const prefijo = customId.startsWith(VINCULAR_BOTON_PREFIX)
    ? VINCULAR_BOTON_PREFIX
    : customId.startsWith(VINCULAR_MODAL_PREFIX)
      ? VINCULAR_MODAL_PREFIX
      : null;
  if (prefijo === null) return null;
  const juego = customId.slice(prefijo.length);
  return (JUEGOS as readonly string[]).includes(juego) ? (juego as VincularJuego) : null;
}

/** True si el customId es un botón de vinculación por DM (`vincular_juego:<juego>`). */
export function esBotonVincularDm(customId: string): boolean {
  return customId.startsWith(VINCULAR_BOTON_PREFIX) && parseVincularJuego(customId) !== null;
}

/** True si el customId es el modal de Riot ID (`vincular_modal:<juego>`). */
export function esModalVincularDm(customId: string): boolean {
  return customId.startsWith(VINCULAR_MODAL_PREFIX) && parseVincularJuego(customId) !== null;
}

/**
 * Fila con los tres botones de juego (LoL / VALORANT / Ambos) para los DM de
 * vinculación. La fila funciona en cualquier DM que la lleve (recordatorio de
 * bienvenida e invitación personal de `/sin-vincular`): el manejador global
 * abre el modal del juego correspondiente.
 */
export function buildVincularJuegoButtons(): ActionRowBuilder<ButtonBuilder>[] {
  const fila = new ActionRowBuilder<ButtonBuilder>();
  for (const juego of JUEGOS) {
    const meta = JUEGO_META[juego];
    fila.addComponents(
      new ButtonBuilder()
        .setCustomId(`${VINCULAR_BOTON_PREFIX}${juego}`)
        .setLabel(meta.botonLabel)
        .setEmoji(juego === 'valorant' ? '🎯' : '🎮')
        .setStyle(juego === 'valorant' ? ButtonStyle.Danger : ButtonStyle.Primary),
    );
  }
  return [fila];
}

/** Modal para escribir el Riot ID del juego elegido (lo abre su botón). */
export function buildVincularModal(juego: VincularJuego): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${VINCULAR_MODAL_PREFIX}${juego}`)
    .setTitle(JUEGO_META[juego].modalTitulo);
  const riotId = new TextInputBuilder()
    .setCustomId('riot_id')
    .setLabel('Tu Riot ID (Nombre#TAG)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Faker#KR1')
    .setRequired(true)
    .setMaxLength(24);
  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(riotId));
  return modal;
}

/**
 * Botón LoL/VALORANT/Ambos del DM: abre el modal del juego correspondiente.
 * No toca `AccountService` (la vinculación ocurre al enviar el modal). Nunca
 * lanza: si el modal no puede abrirse, se responde al usuario.
 */
export async function manejarBotonVincularDm(
  interaction: ButtonInteraction,
): Promise<void> {
  const juego = parseVincularJuego(interaction.customId);
  if (!juego) {
    await interaction
      .reply({ content: '❌ Botón de vinculación desconocido; usa `/vincular` en el servidor.' })
      .catch(() => undefined);
    return;
  }
  try {
    await interaction.showModal(buildVincularModal(juego));
  } catch (error) {
    logger.warn('No se pudo abrir el modal de vinculación por DM', {
      customId: interaction.customId,
      error,
    });
    await interaction
      .reply({
        content: `❌ No pude abrir el formulario de vinculación: ${toUserMessage(error)}`,
      })
      .catch(() => undefined);
  }
}

/**
 * Envío del modal de Riot ID: valida el formato (`parseRiotId`) y vincula con
 * la misma lógica de `AccountService` que `/vincular`:
 *
 * - `valorant` → `linkValorantSecondary` (`valorant_enabled = TRUE`).
 * - `ambos` → `linkAccount` con `clearValorantSecondary: true`
 *   (`valorant_enabled = TRUE`; la misma cuenta rige para ambos juegos).
 * - `lol` → `linkAccount` por defecto (conserva una cuenta VALORANT aparte).
 *
 * Después: rol de verificado (si `VERIFIED_ROLE_ID` está configurado), roles
 * automáticos de rango/main (fire-and-forget) y DM de confirmación con la
 * carta de perfil. Nunca lanza.
 */
export async function manejarModalVincularDm(
  interaction: ModalSubmitInteraction,
  context: BotContext,
): Promise<void> {
  const juego = parseVincularJuego(interaction.customId);
  if (!juego) {
    await interaction
      .reply({ content: '❌ Formulario de vinculación desconocido; usa `/vincular` en el servidor.' })
      .catch(() => undefined);
    return;
  }

  const riotId = interaction.fields.getTextInputValue('riot_id').trim();
  try {
    parseRiotId(riotId); // Valida el formato `Nombre#TAG` (lanza InvalidRiotIdError).
  } catch {
    await interaction.reply({
      content:
        '❌ Ese Riot ID no es válido. Envíamelo en el formato `Nombre#TAG` (por ejemplo: `Faker#KR1`).',
    });
    return;
  }

  await interaction.deferReply();
  try {
    if (juego === 'valorant') {
      await vincularValorantPorDm(interaction, context, riotId);
    } else {
      await vincularLolPorDm(interaction, context, riotId, juego);
    }

    // Rol de verificado (si está configurado) + roles de rango/main (fire-and-forget).
    const roleId = context.config.verifiedRoleId;
    if (roleId) {
      try {
        const guild = await interaction.client.guilds.fetch(context.config.discordGuildId);
        const miembro = await guild.members.fetch(interaction.user.id);
        await ensureVerifiedRole(miembro, roleId, `Cuenta de Riot vinculada vía DM (${juego})`);
      } catch (error) {
        logger.warn('No se pudo asignar el rol tras vincular por DM (modal)', {
          userId: interaction.user.id,
          error,
        });
      }
    }
    syncUserRolesAsync(context, interaction.user.id, `vinculación vía DM (${juego})`);

    // DM de confirmación con carta de perfil (best effort; se envía una sola vez).
    void sendLinkConfirmationDm(context, interaction.user.id, interaction.user.id);
  } catch (error) {
    // Cuenta sin invocador de LoL (¿solo juega VALORANT?): sugerir el botón
    // VALORANT además del comando (el mensaje de error ya lo menciona).
    if (error instanceof NoLoLSummonerError && juego !== 'valorant') {
      await interaction.editReply({
        content: `❌ ${toUserMessage(error)} Pulsa el botón **VALORANT** de este chat o usa \`/vincular\` con la opción \`juego: valorant\`.`,
      });
      return;
    }
    await interaction.editReply({
      content: `❌ No pude vincular tu cuenta. ${toUserMessage(error)}`,
    });
  }
}

/** Vinculación solo-VALORANT por DM (misma lógica que `/vincular ... juego: valorant`). */
async function vincularValorantPorDm(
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
  await interaction.editReply({
    content: [
      `✅ Cuenta de VALORANT **${escapeMarkdown(valorantId)}** vinculada a tu usuario de Discord.`,
      '',
      '🎯 Tu cuenta quedó activa en el poller de VALORANT (reportes automáticos de partidas).',
      '🎮 Si también juegas League of Legends, pulsa el botón **LoL** o usa `/vincular` con la opción `juego: lol`.',
    ].join('\n'),
  });
  // Roles automáticos de VALORANT (rango + agente más jugado): fire-and-forget
  // con force; la vinculación por DM nunca falla por HenrikDev (lento/429) y
  // el worker periódico reintenta la sincronización de roles.
  syncValorantRolesAsync(context, interaction.user.id, 'vinculación VALORANT vía DM');
  logger.info('Cuenta de VALORANT vinculada vía DM (botón/modal)', {
    discordId: interaction.user.id,
    valorantId,
  });
}

/**
 * Vinculación de cuenta principal LoL por DM (`juego: lol` o `ambos`): misma
 * llamada que `/vincular` — `ambos` limpia cualquier cuenta de VALORANT previa
 * distinta (la misma Riot ID rige para ambos juegos).
 */
async function vincularLolPorDm(
  interaction: ModalSubmitInteraction,
  context: BotContext,
  riotId: string,
  juego: VincularJuego,
): Promise<void> {
  const resultado = await context.accounts.linkAccount(
    interaction.user.id,
    riotId,
    interaction.user.id,
    { clearValorantSecondary: juego === 'ambos' },
  );
  const principal = `${resultado.user.gameName}#${resultado.user.tagLine}`;
  const lineas = [
    `✅ ¡Vinculación exitosa! **${escapeMarkdown(resultado.user.gameName)}#${escapeMarkdown(resultado.user.tagLine)}** ya quedó conectada a tu usuario de Discord.`,
    juego === 'ambos'
      ? '🎮🎯 Misma cuenta para LoL y VALORANT: el poller de VALORANT ya escanea tu cuenta.'
      : '🎮 Esta Riot ID quedó vinculada a **League of Legends**.',
  ];

  // `juego: lol` conserva una cuenta de VALORANT aparte: mostrar ambas cuentas.
  const secundaria = resultado.user.valorantRiotId;
  if (
    juego === 'lol' &&
    secundaria &&
    secundaria.trim().toLowerCase() !== principal.trim().toLowerCase()
  ) {
    lineas.push(`🎯 Conservas tu cuenta de VALORANT aparte: **${escapeMarkdown(secundaria)}**.`);
  }

  await interaction.editReply({ content: lineas.join('\n') });

  // Roles automáticos de VALORANT cuando la Riot ID rige para ambos juegos
  // (fire-and-forget; la vinculación nunca depende de HenrikDev).
  if (juego === 'ambos') {
    syncValorantRolesAsync(context, interaction.user.id, 'vinculación LoL+VALORANT vía DM');
  }

  logger.info('Cuenta de Riot vinculada vía DM (botón/modal)', {
    discordId: interaction.user.id,
    juego,
    riotId: principal,
  });
}
