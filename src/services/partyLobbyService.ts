import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Message,
} from 'discord.js';
import { CHAT_LIGOLEYEN_CHANNEL_ID, COLORS } from '../config/constants.js';
import type { BotContext } from '../types/bot.js';
import type {
  LinkedUser,
  PartyLobby,
  PartyLobbyMode,
  PartyLobbyStatus,
  PartySlotKey,
} from '../types/app.js';
import { messageLink } from '../utils/discord.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { formatRank } from '../utils/rank.js';
import { uploadEventBanner } from './cloudinaryService.js';
import { generateSquadContent, type SquadMemberFacts } from './geminiService.js';
import { generateWithCloudflare, readCloudflareImageConfig } from './roastImageService.js';

/**
 * Salas interactivas de `/buscar-equipo`, publicadas directamente en el chat
 * principal `#chat-ligoleyen` (`CHAT_LIGOLEYEN_CHANNEL_ID`).
 *
 * - El estado vive en Neon (`party_lobbies`): TODOS los botones `lobby:*` se
 *   resuelven consultando la base de datos por `message.id`, así que siguen
 *   funcionando aunque el bot se reinicie en Render.
 * - Fila 1 de botones: las 5 líneas (Top/Jg/Mid/Adc/Supp con emoji; un rol
 *   ocupado queda deshabilitado/marcado). Fila 2: `Fill`, `📣 Llamar
 *   faltantes` (cooldown de 10 min atómico vía `last_ping_at`), `🚪 Salir` y
 *   `🔒 Cerrar` (creador o administrador).
 * - Al llenarse la sala (`target_size`): transición atómica `open → full`,
 *   mención de toda la escuadra en #chat-ligoleyen, botones de inscripción
 *   deshabilitados (queda solo 🔒 Cerrar) y póster épico con IA: campeones
 *   reales (Champion Mastery / historial) → `gemini-3.5-flash-lite` (JSON con
 *   `hypeCopy` + `imagePrompt`) → Cloudflare Workers AI
 *   (`@cf/black-forest-labs/flux-2-dev`, fallback automático
 *   `@cf/leonardo/phoenix-1.0` con `negative_prompt`) → Cloudinary
 *   (`ligoleyen/squads`) → `poster_url` en Neon → embed actualizado con
 *   `.setImage()`. Si Cloudflare falla, respaldo con el splash de Data Dragon
 *   del campeón del creador.
 * - El scheduler (cada minuto) expone `runPartyLobbyExpiry`: las salas `open`
 *   con más de 2 horas pasan a `expired` y sus botones se deshabilitan.
 */

export interface PartyLobbyModeMeta {
  label: PartyLobbyMode;
  /** Integrantes necesarios para pasar a `full` (2 en Dúo, 5 en el resto). */
  targetSize: number;
}

/** Modalidades del comando `/buscar-equipo` (etiqueta → cupo objetivo). */
export const PARTY_LOBBY_MODES: readonly PartyLobbyModeMeta[] = [
  { label: 'Flex (5v5)', targetSize: 5 },
  { label: 'Dúo SoloQ (2)', targetSize: 2 },
  { label: 'ARAM / Normales (5)', targetSize: 5 },
  { label: 'Clash (5v5)', targetSize: 5 },
];

/** Claves de cupo en orden de visualización (5 líneas + Fill). */
export const PARTY_SLOT_KEYS: readonly PartySlotKey[] = [
  'top',
  'jg',
  'mid',
  'adc',
  'supp',
  'fill',
];

/** Las 5 líneas de la fila 1 de botones. */
const LANE_SLOT_KEYS: readonly PartySlotKey[] = ['top', 'jg', 'mid', 'adc', 'supp'];

/** Emoji y etiqueta legible de cada cupo. */
const SLOT_META: Record<PartySlotKey, { emoji: string; label: string }> = {
  top: { emoji: '⚔️', label: 'Top' },
  jg: { emoji: '🌲', label: 'Jg' },
  mid: { emoji: '🔥', label: 'Mid' },
  adc: { emoji: '🏹', label: 'Adc' },
  supp: { emoji: '🛡️', label: 'Supp' },
  fill: { emoji: '🃏', label: 'Fill' },
};

/** Antigüedad máxima de una sala `open` antes de expirarla (2 horas). */
const PARTY_LOBBY_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** Cooldown del botón «Llamar faltantes» (10 minutos por sala). */
const PARTY_PING_COOLDOWN_MS = 10 * 60 * 1000;

/** Carpeta fija de Cloudinary para los pósteres de las escuadras. */
const SQUAD_POSTER_FOLDER = 'ligoleyen/squads';

// ── Helpers de cupos ────────────────────────────────────────────────────────

/** Nº de cupos ocupados (cualquier clave de `slots` con un Discord id). */
export function filledSlotCount(slots: PartyLobby['slots']): number {
  let count = 0;
  for (const key of PARTY_SLOT_KEYS) {
    if (typeof slots[key] === 'string') count += 1;
  }
  return count;
}

/** Clave de cupo ocupada por `userId` (null si no está inscrito). */
export function slotOfUser(
  slots: PartyLobby['slots'],
  userId: string,
): PartySlotKey | null {
  for (const key of PARTY_SLOT_KEYS) {
    if (slots[key] === userId) return key;
  }
  return null;
}

/**
 * Qué falta para completar la sala (para el «llamar faltantes»): en Dúo, los
 * integrantes que faltan; en 5v5, las líneas sin ocupante.
 */
function missingSlotLabels(lobby: PartyLobby): string[] {
  if (lobby.targetSize <= 2) {
    const remaining = lobby.targetSize - filledSlotCount(lobby.slots);
    if (remaining <= 0) return [];
    return [`${remaining} integrante${remaining === 1 ? '' : 's'}`];
  }
  return LANE_SLOT_KEYS.filter((key) => !lobby.slots[key]).map(
    (key) => SLOT_META[key].label,
  );
}

/** Mensaje efímero según el estado de la sala (botones sobre salas inactivas). */
function partyStatusMessage(status: PartyLobbyStatus): string {
  switch (status) {
    case 'full':
      return '🏁 Esta sala ya está completa.';
    case 'closed':
      return '🔒 Esta sala fue cerrada.';
    case 'expired':
      return '⌛ Esta sala expiró (2 horas sin completarse).';
    default:
      return '⚠️ Esta sala ya no acepta cambios.';
  }
}

// ── Ruteo de botones (customId con prefijo `lobby:`) ───────────────────────

type PartyLobbyAction = 'role' | 'ping' | 'leave' | 'close';

interface ParsedPartyCustomId {
  lobbyId: number;
  action: PartyLobbyAction;
  /** Solo presente en la acción `role`. */
  slot?: PartySlotKey;
}

/**
 * Formatos aceptados: `lobby:<id>:role:<clave>` · `lobby:<id>:ping` ·
 * `lobby:<id>:leave` · `lobby:<id>:close`.
 */
function parsePartyCustomId(customId: string): ParsedPartyCustomId | null {
  const parts = customId.split(':');
  if (parts.length < 3 || parts[0] !== 'lobby') return null;
  const lobbyId = Number(parts[1]);
  if (!Number.isInteger(lobbyId) || lobbyId <= 0) return null;
  const action = parts[2];
  if (action === 'role') {
    const slot = parts[3];
    if (!slot || !PARTY_SLOT_KEYS.includes(slot as PartySlotKey)) return null;
    return { lobbyId, action, slot: slot as PartySlotKey };
  }
  if (action === 'ping' || action === 'leave' || action === 'close') {
    return parts.length === 3 ? { lobbyId, action } : null;
  }
  return null;
}

/**
 * Router global de los botones `lobby:*` (lo llama `index.ts`). SIEMPRE
 * resuelve la sala consultando Neon por `interaction.message.id`: el estado
 * de los cupos sobrevive a los reinicios del bot en Render.
 */
export async function handlePartyLobbyButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const parsed = parsePartyCustomId(interaction.customId);
  if (!parsed) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  let lobby: PartyLobby | null = null;
  try {
    lobby = await context.database.getPartyLobbyByMessageId(interaction.message.id);
  } catch (error) {
    logger.warn('No se pudo leer la sala /buscar-equipo desde Neon', {
      messageId: interaction.message.id,
      error,
    });
  }
  if (!lobby) {
    await interaction.reply({
      content: '⚠️ Esta sala ya no existe o fue eliminada.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  switch (parsed.action) {
    case 'role': {
      const slot = parsed.slot;
      if (!slot) {
        await interaction.reply({
          content: 'Botón no reconocido.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await handleRoleButton(interaction, context, lobby, slot);
      return;
    }
    case 'ping':
      await handlePingButton(interaction, context, lobby);
      return;
    case 'leave':
      await handleLeaveButton(interaction, context, lobby);
      return;
    case 'close':
      await handleCloseButton(interaction, context, lobby);
      return;
  }
}

// ── Handlers de botón ───────────────────────────────────────────────────────

/**
 * Inscripción/cambio de rol: el cupo se guarda en Neon y el embed se refresca.
 * Si la pulsación llena la sala, la transición `open → full` es atómica
 * (`claimPartyLobbyFull`): solo el ganador anuncia la escuadra y lanza el
 * póster épico con IA (fire-and-forget).
 */
async function handleRoleButton(
  interaction: ButtonInteraction,
  context: BotContext,
  lobby: PartyLobby,
  slot: PartySlotKey,
): Promise<void> {
  const userId = interaction.user.id;

  if (lobby.status !== 'open') {
    await interaction.reply({
      content: partyStatusMessage(lobby.status),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const currentKey = slotOfUser(lobby.slots, userId);
  const occupant = lobby.slots[slot];

  if (currentKey === slot) {
    await interaction.reply({
      content: `Ya estás inscrito como **${SLOT_META[slot].label}**.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (occupant && occupant !== userId) {
    await interaction.reply({
      content: `⚠️ El rol **${SLOT_META[slot].label}** ya está ocupado por <@${occupant}>. Elige otro rol libre.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const filled = filledSlotCount(lobby.slots);
  if (!currentKey && filled >= lobby.targetSize) {
    await interaction.reply({
      content: '⚠️ La sala ya está completa.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Aplica el cupo: movimiento de rol (si el usuario ya estaba inscrito y
  // pulsa otro libre) o nueva inscripción.
  const slots: PartyLobby['slots'] = { ...lobby.slots };
  if (currentKey) delete slots[currentKey];
  slots[slot] = userId;

  try {
    await context.database.updatePartyLobbySlots(lobby.id, slots);
  } catch (error) {
    logger.warn('No se pudo guardar el cupo de la sala /buscar-equipo', {
      lobbyId: lobby.id,
      error,
    });
    await interaction.reply({
      content: '⚠️ No pude guardar tu cupo ahora mismo. Inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const updated: PartyLobby = { ...lobby, slots };
  const willBeFull = filledSlotCount(slots) >= updated.targetSize;

  // Transición atómica open → full (solo el que llenó el último cupo gana).
  const becameFull = willBeFull
    ? await context.database.claimPartyLobbyFull(lobby.id).catch(() => false)
    : false;

  // Confirmación efímera (avisa cómo vincular si el usuario no tiene Riot).
  const lines = [
    currentKey
      ? `🔄 Cambiaste de rol: ahora eres **${SLOT_META[slot].label}**.`
      : `✅ ¡Te uniste como **${SLOT_META[slot].label}**!`,
  ];
  if (becameFull) {
    lines.push(
      '🏁 ¡Sala completa! Mencioné a la escuadra en el canal y estoy generando el póster épico con IA. 🎨',
    );
  }
  const linked = await context.database.getLinkedUserByDiscordId(userId).catch(() => null);
  if (!linked) {
    lines.push(
      '💡 No tienes cuenta de Riot vinculada: usa `/vincular Nombre#TAG` para mostrar tu Riot ID y elo en la sala.',
    );
  }
  await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });

  if (becameFull) {
    const full: PartyLobby = { ...updated, status: 'full' };
    await refreshPartyLobbyEmbed(context, full);
    await announceFullSquad(context, full);
    // Póster épico con IA (fire-and-forget: nunca rompe la interacción).
    void runSquadPosterPipeline(context, full).catch((error: unknown) =>
      logger.warn('Falló el póster de la escuadra /buscar-equipo', {
        lobbyId: lobby.id,
        error,
      }),
    );
    return;
  }

  await refreshPartyLobbyEmbed(context, updated);
}

/**
 * «Llamar faltantes»: publica en #chat-ligoleyen las líneas que faltan, con
 * cooldown atómico de 10 minutos (`last_ping_at` en Neon).
 */
async function handlePingButton(
  interaction: ButtonInteraction,
  context: BotContext,
  lobby: PartyLobby,
): Promise<void> {
  if (lobby.status !== 'open') {
    await interaction.reply({
      content: partyStatusMessage(lobby.status),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const missing = missingSlotLabels(lobby);
  if (missing.length === 0) {
    await interaction.reply({
      content: 'No faltan cupos en esta sala.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const claimed = await context.database
    .claimPartyLobbyPing(lobby.id, PARTY_PING_COOLDOWN_MS)
    .catch(() => false);
  if (!claimed) {
    await interaction.reply({
      content:
        '⏳ Ya se llamó a los faltantes hace menos de 10 minutos. Espera un poco e inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const channel = await resolveChatChannel(context);
  if (!channel) {
    await interaction.reply({
      content: '⚠️ No encontré #chat-ligoleyen para publicar el llamado.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    await channel.send({
      content: `📣 **¡Faltan ${missing.join(' y ')}!** La sala «${lobby.mode}» de <@${lobby.creatorId}> está esperando. ¡Únete con \`/buscar-equipo\` o pulsa un rol en su mensaje!`,
      allowedMentions: { users: [lobby.creatorId] },
    });
  } catch (error) {
    logger.warn('No se pudo publicar el llamado de la sala /buscar-equipo', {
      lobbyId: lobby.id,
      error,
    });
    await interaction.reply({
      content: '⚠️ No pude publicar el llamado en el canal.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.reply({
    content: '📣 Llamado publicado en el canal.',
    flags: MessageFlags.Ephemeral,
  });
}

/** «Salir»: libera el cupo del usuario (solo en salas `open`). */
async function handleLeaveButton(
  interaction: ButtonInteraction,
  context: BotContext,
  lobby: PartyLobby,
): Promise<void> {
  if (lobby.status !== 'open') {
    await interaction.reply({
      content: partyStatusMessage(lobby.status),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const key = slotOfUser(lobby.slots, interaction.user.id);
  if (!key) {
    await interaction.reply({
      content: 'No estás inscrito en esta sala.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const slots: PartyLobby['slots'] = { ...lobby.slots };
  delete slots[key];
  try {
    await context.database.updatePartyLobbySlots(lobby.id, slots);
  } catch (error) {
    logger.warn('No se pudo guardar la salida de la sala /buscar-equipo', {
      lobbyId: lobby.id,
      error,
    });
  }

  await refreshPartyLobbyEmbed(context, { ...lobby, slots });
  await interaction.reply({
    content: `👋 Saliste de la sala. El rol **${SLOT_META[key].label}** quedó libre.`,
    flags: MessageFlags.Ephemeral,
  });
}

/** «Cerrar»: solo el creador de la sala o un administrador. */
async function handleCloseButton(
  interaction: ButtonInteraction,
  context: BotContext,
  lobby: PartyLobby,
): Promise<void> {
  const isAdmin =
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
  const isCreator = lobby.creatorId === interaction.user.id;
  if (!isAdmin && !isCreator) {
    await interaction.reply({
      content: '⛔ Solo el creador de la sala o un administrador pueden cerrarla.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const changed = await context.database
    .setPartyLobbyStatus(lobby.id, 'closed')
    .catch(() => false);
  if (!changed) {
    await interaction.reply({
      content: '⚠️ La sala ya estaba cerrada o expirada.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await refreshPartyLobbyEmbed(context, { ...lobby, status: 'closed' });
  await interaction.reply({ content: '🔒 Sala cerrada.', flags: MessageFlags.Ephemeral });
  logger.info('Sala /buscar-equipo cerrada desde el botón', {
    lobbyId: lobby.id,
    userId: interaction.user.id,
  });
}

// ── Creación de la sala (comando /buscar-equipo) ───────────────────────────

export interface CreatePartyLobbyInput {
  mode: PartyLobbyMode;
  role: PartySlotKey;
  note: string | null;
}

export type CreatePartyLobbyResult =
  | {
      ok: true;
      lobbyId: number;
      messageId: string;
      messageLink: string;
      mode: PartyLobbyMode;
      roleLabel: string;
    }
  | { ok: false; message: string };

/**
 * Crea la sala en Neon (con el creador inscrito automáticamente en su rol),
 * publica el embed interactivo en #chat-ligoleyen y guarda `message_id` para
 * que los botones resuelvan la sala incluso tras un reinicio de Render.
 */
export async function createPartyLobby(
  context: BotContext,
  interaction: ChatInputCommandInteraction,
  input: CreatePartyLobbyInput,
): Promise<CreatePartyLobbyResult> {
  const guild = interaction.guild;
  if (!guild) {
    return { ok: false, message: '⚠️ Usa `/buscar-equipo` dentro del servidor.' };
  }

  const modeMeta = PARTY_LOBBY_MODES.find((mode) => mode.label === input.mode);
  if (!modeMeta) {
    return { ok: false, message: '⚠️ Modo no reconocido. Vuelve a ejecutar el comando.' };
  }

  const channel = await resolveChatChannel(context);
  if (!channel) {
    return {
      ok: false,
      message:
        '⚠️ No encontré el canal #chat-ligoleyen para publicar la sala. Revisa los permisos del bot.',
    };
  }

  // El creador queda inscrito automáticamente en el rol elegido.
  const slots: PartyLobby['slots'] = { [input.role]: interaction.user.id };

  let lobbyId: number;
  try {
    lobbyId = await context.database.createPartyLobby({
      channelId: channel.id,
      creatorId: interaction.user.id,
      mode: input.mode,
      targetSize: modeMeta.targetSize,
      note: input.note,
      slots,
    });
  } catch (error) {
    logger.error('No se pudo guardar la sala /buscar-equipo en Neon', { error });
    return {
      ok: false,
      message: '⚠️ No pude guardar la sala en la base de datos. Inténtalo de nuevo.',
    };
  }

  const lobby: PartyLobby = {
    id: lobbyId,
    messageId: null,
    channelId: channel.id,
    creatorId: interaction.user.id,
    mode: input.mode,
    targetSize: modeMeta.targetSize,
    note: input.note,
    slots,
    status: 'open',
    lastPingAt: null,
    posterUrl: null,
    createdAt: new Date().toISOString(),
  };

  const occupants = await describeAllOccupants(context, lobby);
  let message: Message;
  try {
    message = await channel.send({
      embeds: [buildPartyLobbyEmbed(lobby, occupants, null)],
      components: buildPartyLobbyComponents(lobby),
    });
  } catch (error) {
    logger.error('No se pudo publicar el embed de la sala /buscar-equipo', { error });
    return {
      ok: false,
      message: '⚠️ No pude publicar la sala en #chat-ligoleyen. Revisa los permisos del bot.',
    };
  }

  await context.database
    .setPartyLobbyMessageId(lobbyId, message.id)
    .catch((error: unknown) =>
      logger.warn('No se pudo guardar message_id de la sala /buscar-equipo', {
        lobbyId,
        error,
      }),
    );

  logger.info('Sala /buscar-equipo creada', {
    lobbyId,
    channelId: channel.id,
    creatorId: interaction.user.id,
    mode: input.mode,
  });

  return {
    ok: true,
    lobbyId,
    messageId: message.id,
    messageLink: messageLink(guild.id, channel.id, message.id),
    mode: input.mode,
    roleLabel: SLOT_META[input.role].label,
  };
}

// ── Sala completa: anuncio + póster épico con IA ───────────────────────────

/** Menciona a TODA la escuadra en #chat-ligoleyen (listos para entrar a voz). */
async function announceFullSquad(context: BotContext, lobby: PartyLobby): Promise<void> {
  const memberIds = PARTY_SLOT_KEYS.map((key) => lobby.slots[key]).filter(
    (value): value is string => typeof value === 'string',
  );
  const channel = await resolveChatChannel(context);
  if (!channel) {
    logger.warn('No se encontró #chat-ligoleyen para anunciar la escuadra completa', {
      lobbyId: lobby.id,
    });
    return;
  }
  try {
    await channel.send({
      content: `🎉 **¡Escuadra completa!** ${memberIds
        .map((id) => `<@${id}>`)
        .join(' ')} — listos para entrar a voz. ¡A ganar la próxima! 🏆`,
      allowedMentions: { users: memberIds },
    });
  } catch (error) {
    logger.warn('No se pudo anunciar la escuadra completa en #chat-ligoleyen', {
      lobbyId: lobby.id,
      error,
    });
  }
}

/**
 * Pipeline del póster épico (se ejecuta fire-and-forget al llenarse la sala):
 *
 * 1. Campeones reales de cada integrante (Champion Mastery top 3; respaldo:
 *    campeón de la última partida del historial reciente).
 * 2. UNA llamada a `GEMINI_TEXT_MODEL` (default `gemini-3.5-flash-lite`) que
 *    devuelve JSON con `hypeCopy` (español, < 220) + `imagePrompt` (inglés,
 *    300–450, sin texto en la imagen).
 * 3. Cloudflare Workers AI (`@cf/black-forest-labs/flux-2-dev`, fallback
 *    automático `@cf/leonardo/phoenix-1.0` con `negative_prompt`) → subida a
 *    Cloudinary (`ligoleyen/squads`) → `poster_url` en Neon → embed
 *    actualizado con `.setImage(posterUrl)`.
 * 4. Si Cloudflare falla (o no está configurado), respaldo garantizado: splash
 *    de Data Dragon del campeón del creador.
 */
async function runSquadPosterPipeline(context: BotContext, lobby: PartyLobby): Promise<void> {
  console.info(`[squad] lobby #${lobby.id} completo; generando póster épico de la escuadra`);

  // 1) Estado más reciente desde Neon (por si alguien cerró la sala mientras).
  const fresh =
    (await context.database.getPartyLobbyById(lobby.id).catch(() => null)) ?? lobby;
  const memberIds = PARTY_SLOT_KEYS.map((key) => fresh.slots[key]).filter(
    (value): value is string => typeof value === 'string',
  );
  const slotByUser = new Map<string, PartySlotKey>();
  for (const key of PARTY_SLOT_KEYS) {
    const userId = fresh.slots[key];
    if (typeof userId === 'string') slotByUser.set(userId, key);
  }

  // 2) Hechos reales de cada integrante: Riot ID, elo y campeones principales.
  const members: SquadMemberFacts[] = [];
  const allChampionNames: string[] = [];
  for (const userId of memberIds) {
    const slotKey = slotByUser.get(userId);
    const roleLabel = slotKey ? SLOT_META[slotKey].label : 'Fill';
    const linked = await context.database.getLinkedUserByDiscordId(userId).catch(() => null);
    if (!linked) {
      members.push({ riotId: 'sin vincular', roleLabel, rankText: 'sin elo', champions: [] });
      continue;
    }
    const champions = await resolveMemberChampions(context, linked);
    allChampionNames.push(...champions);
    let rankText = 'sin elo';
    try {
      const ranks = await context.riot.getRankSet(linked.puuid);
      // Flex y Clash muestran el elo de flex; el resto, el de solo/dúo.
      const wantsFlex = fresh.mode === 'Flex (5v5)' || fresh.mode === 'Clash (5v5)';
      rankText = formatRank(wantsFlex ? ranks.flex : ranks.solo);
    } catch (error) {
      logger.debug('[squad] no se pudo leer el elo de un integrante', { error });
    }
    members.push({
      riotId: `${linked.gameName}#${linked.tagLine}`,
      roleLabel,
      rankText,
      champions,
    });
  }

  // 3) Gemini: hypeCopy + imagePrompt en UNA sola respuesta JSON.
  const content = await generateSquadContent(context.config, {
    mode: fresh.mode,
    note: fresh.note,
    members,
  });

  // 4) Imagen: Cloudflare Workers AI → Cloudinary; si falla, splash de Riot.
  let posterUrl: string | null = null;
  const prompt = content?.imagePrompt ?? buildSquadFallbackImagePrompt(allChampionNames);
  const cfConfig = readCloudflareImageConfig();
  if (cfConfig) {
    console.info(`[squad] generando póster con Cloudflare Workers AI (${cfConfig.model})`);
    const buffer = await generateWithCloudflare(cfConfig, prompt);
    if (buffer) {
      const uploaded = await uploadEventBanner(
        buffer,
        `squad-lobby-${fresh.id}`,
        SQUAD_POSTER_FOLDER,
      );
      if (uploaded.ok) {
        posterUrl = uploaded.result.secureUrl;
        console.info(`[squad] subido a Cloudinary: ${posterUrl}`);
      } else {
        console.warn(`[squad] subida a cloudinary falló: ${uploaded.message}`);
      }
    }
  } else {
    console.info('[squad] cloudflare no configurado; se usa el fallback de splash de Data Dragon');
  }
  if (!posterUrl) {
    posterUrl = await resolveCreatorSplashFallback(context, fresh);
    if (posterUrl) console.info(`[squad] fallback a Data Dragon: ${posterUrl}`);
  }

  if (posterUrl) {
    await context.database
      .setPartyLobbyPoster(fresh.id, posterUrl)
      .catch(() => undefined);
  }

  // 5) Actualiza el embed de la sala con el póster y el copy épico.
  const latest =
    (await context.database.getPartyLobbyById(fresh.id).catch(() => null)) ?? fresh;
  await refreshPartyLobbyEmbed(
    context,
    { ...latest, posterUrl: latest.posterUrl ?? posterUrl },
    content?.hypeCopy ?? null,
  );
  console.info('[squad] pipeline del póster finalizado', {
    lobbyId: fresh.id,
    posterUrl,
    hasHypeCopy: content?.hypeCopy != null,
  });
}

/**
 * Campeones principales de un integrante vinculado: Champion Mastery (top 3);
 * si no hay masteries legibles, el campeón de su última partida del historial
 * reciente. Nunca lanza: devuelve `[]` si nada funcionó.
 */
async function resolveMemberChampions(
  context: BotContext,
  linked: LinkedUser,
): Promise<string[]> {
  try {
    const masteries = await context.riot.getTopMasteries(linked.puuid, 3);
    if (masteries.length > 0) {
      const catalog = await context.ddragon.getChampionCatalog();
      const names = masteries
        .map((mastery) => catalog.byKey.get(mastery.championId)?.name)
        .filter((name): name is string => Boolean(name));
      if (names.length > 0) return names.slice(0, 3);
    }
  } catch (error) {
    logger.debug('[squad] mastery no disponible; se intentará con el historial', { error });
  }
  try {
    const matchIds = await context.riot.getRecentMatchIds(linked.puuid, 1);
    const matchId = matchIds[0];
    if (matchId) {
      const match = await context.riot.getMatch(matchId);
      const participant = match.info.participants.find((p) => p.puuid === linked.puuid);
      if (participant) {
        const catalog = await context.ddragon.getChampionCatalog();
        const name = catalog.byKey.get(participant.championId)?.name ?? null;
        if (name) return [name];
      }
    }
  } catch (error) {
    logger.debug('[squad] historial de partidas no disponible para los campeones', { error });
  }
  return [];
}

/**
 * Respaldo del póster cuando Cloudflare falla: splash de Data Dragon del
 * campeón principal del creador (mastery o última partida). null si no se
 * puede resolver (el embed queda sin imagen).
 */
async function resolveCreatorSplashFallback(
  context: BotContext,
  lobby: PartyLobby,
): Promise<string | null> {
  const linked = await context.database
    .getLinkedUserByDiscordId(lobby.creatorId)
    .catch(() => null);
  if (!linked) return null;
  try {
    const champions = await resolveMemberChampions(context, linked);
    const firstName = champions[0];
    if (!firstName) return null;
    const catalog = await context.ddragon.getChampionCatalog();
    const champion = catalog.list.find((candidate) => candidate.name === firstName);
    return champion?.splashUrl ?? null;
  } catch (error) {
    logger.debug('[squad] no se pudo resolver el splash del creador', { error });
    return null;
  }
}

/** Prompt local de respaldo para Workers AI si Gemini no devuelve imagePrompt. */
function buildSquadFallbackImagePrompt(championNames: readonly string[]): string {
  const champions =
    championNames.length > 0
      ? championNames.slice(0, 5).join(', ')
      : 'a League of Legends champion';
  return (
    `Epic League of Legends splash art: ${champions} standing together as a squad, heroic poses, ` +
    `Summoner's Rift scenery, cinematic dramatic lighting, epic high-detail digital painting, Runeterra key-art vibe. ` +
    'Absolutely no text, no letters, no words, no numbers, no logos, no watermarks and no UI elements; pure artwork only.'
  );
}

// ── Expiración automática (la llama el scheduler cada minuto) ──────────────

/**
 * Cierra automáticamente las salas `open` con más de 2 horas de antigüedad:
 * `status = 'expired'` (transición atómica) y sus botones quedan
 * deshabilitados al refrescar el embed. Sobrevive a reinicios de Render
 * porque el estado vive en Neon.
 */
export async function runPartyLobbyExpiry(context: BotContext): Promise<void> {
  const expired = await context.database.listExpiredOpenPartyLobbies(PARTY_LOBBY_MAX_AGE_MS);
  for (const lobby of expired) {
    try {
      const claimed = await context.database.claimPartyLobbyExpired(lobby.id);
      if (!claimed) continue; // otro tick/instancia ya la expiró
      await refreshPartyLobbyEmbed(context, { ...lobby, status: 'expired' });
      logger.info('Sala /buscar-equipo expirada (2 h sin completarse)', {
        lobbyId: lobby.id,
      });
    } catch (error) {
      logger.warn('Falló la expiración de una sala /buscar-equipo', {
        lobbyId: lobby.id,
        error,
      });
    }
  }
}

// ── Embed, botones y lectura de ocupantes ──────────────────────────────────

interface OccupantView {
  userId: string;
  /** Cuenta de Riot vinculada en Neon (null si no está vinculada). */
  linked: LinkedUser | null;
  /** Elo actual (p. ej. `Oro II · 45 LP`); null si no está vinculado. */
  rankText: string | null;
}

/** Riot ID + elo actual de un ocupante (Flex/Clash → elo flex; resto → solo). */
async function describeOccupant(
  context: BotContext,
  userId: string,
  mode: PartyLobbyMode,
): Promise<OccupantView> {
  const linked = await context.database.getLinkedUserByDiscordId(userId).catch(() => null);
  if (!linked) return { userId, linked: null, rankText: null };

  let rankText: string | null = null;
  try {
    const ranks = await context.riot.getRankSet(linked.puuid);
    const wantsFlex = mode === 'Flex (5v5)' || mode === 'Clash (5v5)';
    rankText = formatRank(wantsFlex ? ranks.flex : ranks.solo);
  } catch (error) {
    logger.debug('No se pudo leer el elo de un integrante de la sala', { error });
  }
  return { userId, linked, rankText };
}

/** Vista de TODOS los ocupantes de la sala (mención + Riot ID + elo). */
async function describeAllOccupants(
  context: BotContext,
  lobby: PartyLobby,
): Promise<Map<string, OccupantView>> {
  const occupants = new Map<string, OccupantView>();
  for (const key of PARTY_SLOT_KEYS) {
    const userId = lobby.slots[key];
    if (typeof userId !== 'string' || occupants.has(userId)) continue;
    occupants.set(userId, await describeOccupant(context, userId, lobby.mode));
  }
  return occupants;
}

/** #chat-ligoleyen (canal fijo donde vive la sala y sus anuncios). */
async function resolveChatChannel(context: BotContext) {
  const channel = await context.client.channels
    .fetch(CHAT_LIGOLEYEN_CHANNEL_ID)
    .catch(() => null);
  if (!channel || !channel.isTextBased() || !channel.isSendable()) return null;
  return channel;
}

/** Vuelve a pintar el embed + botones de la sala tras un cambio de estado. */
async function refreshPartyLobbyEmbed(
  context: BotContext,
  lobby: PartyLobby,
  hypeCopy: string | null = null,
): Promise<void> {
  if (!lobby.messageId) return;
  try {
    const channel = await resolveChatChannel(context);
    if (!channel) return;
    const message = await channel.messages.fetch(lobby.messageId).catch(() => null);
    if (!message) return; // el mensaje ya no existe
    const occupants = await describeAllOccupants(context, lobby);
    await message.edit({
      embeds: [buildPartyLobbyEmbed(lobby, occupants, hypeCopy)],
      components: buildPartyLobbyComponents(lobby),
    });
  } catch (error) {
    logger.warn('No se pudo actualizar el embed de la sala /buscar-equipo', {
      lobbyId: lobby.id,
      error,
    });
  }
}

/** Línea de un cupo: mención + Riot ID + elo (o aviso de «sin vincular»). */
function renderSlotLine(
  key: PartySlotKey,
  lobby: PartyLobby,
  occupants: ReadonlyMap<string, OccupantView>,
): string {
  const meta = SLOT_META[key];
  const userId = lobby.slots[key];
  if (typeof userId !== 'string') {
    return `${meta.emoji} **${meta.label}:** _libre — pulsa el botón_`;
  }
  const view = occupants.get(userId);
  const mention = `<@${userId}>`;
  if (!view || !view.linked) {
    return `${meta.emoji} **${meta.label}:** ${mention} — _sin vincular (\`/vincular\`)_`;
  }
  const riotId = `**${view.linked.gameName}#${view.linked.tagLine}**`;
  const rank = view.rankText ? ` · ${view.rankText}` : '';
  return `${meta.emoji} **${meta.label}:** ${mention} — ${riotId}${rank}`;
}

/** unix ms seguro para el `<t:…:R>` del footer (createdAt puede venir vacío). */
function lobbyCreatedUnixMs(createdAt: string): number {
  const parsed = Date.parse(createdAt);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

/** Embed de la sala: estado, cupos por rol con Riot ID + elo y póster IA. */
function buildPartyLobbyEmbed(
  lobby: PartyLobby,
  occupants: ReadonlyMap<string, OccupantView>,
  hypeCopy: string | null,
): EmbedBuilder {
  const filled = filledSlotCount(lobby.slots);
  const inactive = lobby.status === 'closed' || lobby.status === 'expired';

  const title =
    lobby.status === 'full'
      ? `🏁 Escuadra completa · ${lobby.mode}`
      : lobby.status === 'closed'
        ? `🔒 Sala cerrada · ${lobby.mode}`
        : lobby.status === 'expired'
          ? `⌛ Sala expirada · ${lobby.mode}`
          : `🔎 Buscando equipo · ${lobby.mode}`;

  const color =
    lobby.status === 'full' ? COLORS.win : lobby.status === 'open' ? COLORS.brand : COLORS.neutral;

  const lines: string[] = [
    `👑 Creador: <@${lobby.creatorId}>`,
    `🎮 Modo: **${lobby.mode}** · 👥 Integrantes: **${filled}/${lobby.targetSize}**`,
  ];
  if (lobby.note) lines.push(`📝 Nota: ${truncate(lobby.note, 200)}`);
  lines.push('');
  for (const key of PARTY_SLOT_KEYS) {
    lines.push(renderSlotLine(key, lobby, occupants));
  }
  lines.push('');
  if (lobby.status === 'full') {
    lines.push('🏁 **¡Escuadra completa!** Todos listos para entrar a voz. 🎙️');
  } else if (lobby.status === 'expired') {
    lines.push('⌛ La sala caducó tras 2 horas sin completarse.');
  } else if (lobby.status === 'closed') {
    lines.push('🔒 La sala fue cerrada.');
  } else {
    lines.push('🟢 Sala abierta — pulsa un rol para unirte.');
  }

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(lines.join('\n'))
    .setFooter({
      text: `LOLSITO · /buscar-equipo · creada <t:${Math.floor(
        lobbyCreatedUnixMs(lobby.createdAt) / 1000,
      )}:R>`,
    })
    .setTimestamp(new Date());

  // Póster épico de la escuadra (Cloudflare → Cloudinary) o splash de respaldo.
  if (lobby.posterUrl) embed.setImage(lobby.posterUrl);
  if (hypeCopy) {
    embed.addFields({
      name: '📣 Presentación de la escuadra',
      value: truncate(hypeCopy, 1024),
      inline: false,
    });
  }
  return embed;
}

/**
 * Botones de la sala:
 * - `open`: fila 1 con las 5 líneas (rol ocupado → deshabilitado/marcado) y
 *   fila 2 con Fill, 📣 Llamar faltantes, 🚪 Salir y 🔒 Cerrar.
 * - `full`: deshabilita los botones de inscripción y deja SOLO 🔒 Cerrar.
 * - `closed`/`expired`: conserva los botones pero todos deshabilitados.
 */
function buildPartyLobbyComponents(lobby: PartyLobby): ActionRowBuilder<ButtonBuilder>[] {
  const roleButton = (key: PartySlotKey): ButtonBuilder => {
    const meta = SLOT_META[key];
    const occupant = lobby.slots[key];
    const button = new ButtonBuilder()
      .setCustomId(`lobby:${lobby.id}:role:${key}`)
      .setLabel(
        occupant ? `${meta.emoji} ${meta.label} · ocupado` : `${meta.emoji} ${meta.label}`,
      )
      .setStyle(occupant ? ButtonStyle.Secondary : ButtonStyle.Primary);
    if (occupant) button.setDisabled(true);
    return button;
  };

  const closeButton = (): ButtonBuilder =>
    new ButtonBuilder()
      .setCustomId(`lobby:${lobby.id}:close`)
      .setLabel('Cerrar')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger);

  if (lobby.status === 'full') {
    return [new ActionRowBuilder<ButtonBuilder>().addComponents(closeButton())];
  }

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...LANE_SLOT_KEYS.map((key) => roleButton(key)),
  );
  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    roleButton('fill'),
    new ButtonBuilder()
      .setCustomId(`lobby:${lobby.id}:ping`)
      .setLabel('Llamar faltantes')
      .setEmoji('📣')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`lobby:${lobby.id}:leave`)
      .setLabel('Salir')
      .setEmoji('🚪')
      .setStyle(ButtonStyle.Secondary),
    closeButton(),
  );

  if (lobby.status === 'closed' || lobby.status === 'expired') {
    for (const row of [row1, row2]) {
      for (const component of row.components) {
        component.setDisabled(true);
      }
    }
  }
  return [row1, row2];
}