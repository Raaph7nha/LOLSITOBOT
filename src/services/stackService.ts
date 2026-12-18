import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type Guild,
  type NonThreadGuildBasedChannel,
  type VoiceChannel,
} from 'discord.js';
import { COLORS, FIXED_LOL_CHANNEL_IDS } from '../config/constants.js';
import type { BotContext } from '../types/bot.js';
import { queueLabel, truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { escapeMarkdown } from '../utils/text.js';
import type { ActiveGameStackSnapshot } from '../workers/teamMatchWorker.js';

/**
 * `/stacks`: detección de grupos activos (stacks) y flujo de solicitud de
 * cupo con aprobación por botones.
 *
 * Cruza dos fuentes SIN llamadas extra masivas a Riot:
 * a) Salas de voz activas dentro de la categoría fija de LoL (ignorando AFK y
 *    el canal base `CREAR`) con ≥ 2 miembros humanos conectados.
 * b) Partidas activas detectadas por el worker de scouting (TeamMatchWorker),
 *    donde ≥ 2 usuarios de `linked_users` comparten `gameId` (snapshot en
 *    memoria, refrescado en cada tick). Si el grupo ya está en la misma sala
 *    de voz, se fusiona en un solo stack para no duplicarlo.
 */

/** Categoría fija de voz de LoL donde se buscan los stacks. */
const STACK_VOICE_CATEGORY_ID = FIXED_LOL_CHANNEL_IDS.voiceCategory;

/** Cola Solo/Dúo (420) → 2 cupos; el resto (Flex/Normal/ARAM/Voz) → 5. */
const SOLO_DUO_QUEUE_ID = 420;
const MAX_SLOTS_SOLO_DUO = 2;
const MAX_SLOTS_DEFAULT = 5;

/** Cooldown entre solicitudes de un mismo usuario al mismo stack. */
const REQUEST_COOLDOWN_MS = 60_000;
/** TTL de una solicitud pendiente (si el líder nunca responde). */
const PENDING_REQUEST_TTL_MS = 10 * 60_000;

export interface StackMember {
  discordId: string;
  displayName: string;
}

export interface ActiveStack {
  /** Id estable: `voice:<channelId>` o `game:<gameId>`. */
  id: string;
  name: string;
  voiceChannelId: string | null;
  /** Canal de texto del lobby de /buscar-team (si el stack es un lobby). */
  textChannelId: string | null;
  leaderId: string | null;
  members: StackMember[];
  status: 'lobby' | 'in_game';
  gameMode: string | null;
  gameMinutes: number | null;
  maxSlots: number;
  currentCount: number;
  openSlots: number;
}

interface StackDraft {
  id: string;
  name: string;
  voiceChannelId: string | null;
  textChannelId: string | null;
  leaderId: string | null;
  memberIds: Set<string>;
  displayNames: Map<string, string>;
  game: {
    queueId: number | null;
    mode: string;
    startMs: number | null;
  } | null;
}

interface PendingJoinRequest {
  requesterId: string;
  stackId: string;
  stackName: string;
  voiceChannelId: string | null;
  textChannelId: string | null;
  leaderId: string | null;
  memberIds: string[];
  createdAt: number;
}

/** Solicitudes pendientes, key `${requesterId}|${stackId}`. */
const pendingRequests = new Map<string, PendingJoinRequest>();
/** Cooldown `${requesterId}|${stackId}` → timestamp de la última solicitud. */
const requestCooldowns = new Map<string, number>();

function requestKey(requesterId: string, stackId: string): string {
  return `${requesterId}|${stackId}`;
}

function purgeStaleRequests(nowMs: number): void {
  for (const [key, request] of pendingRequests) {
    if (nowMs - request.createdAt > PENDING_REQUEST_TTL_MS) pendingRequests.delete(key);
  }
  for (const [key, timestamp] of requestCooldowns) {
    if (nowMs - timestamp > REQUEST_COOLDOWN_MS * 5) requestCooldowns.delete(key);
  }
}

// ── Detección de stacks ──────────────────────────────────────────────────────

/**
 * Lista los stacks activos de un guild: salas de voz con ≥ 2 humanos + grupos
 * en partida detectados por el worker (fusionados cuando comparten sala de
 * voz). Nunca lanza: ante cualquier fallo devuelve [].
 */
export async function listActiveStacks(
  context: BotContext,
  guild: Guild,
): Promise<ActiveStack[]> {
  try {
    const drafts = await collectVoiceStackDrafts(context, guild);
    applyGameSnapshots(context, guild, drafts);
    return drafts
      .map(finalizeDraft)
      .filter((stack) => stack.currentCount >= 2)
      .sort((a, b) => b.openSlots - a.openSlots || a.name.localeCompare(b.name));
  } catch (error) {
    logger.warn('No se pudo listar los stacks activos', { guildId: guild.id, error });
    return [];
  }
}

/** a) Salas de voz de la categoría fija con ≥ 2 miembros humanos. */
async function collectVoiceStackDrafts(
  context: BotContext,
  guild: Guild,
): Promise<StackDraft[]> {
  let channels = [...guild.channels.cache.values()];
  const categoryHasChannels = channels.some(
    (channel) => channel.parentId === STACK_VOICE_CATEGORY_ID,
  );
  if (!categoryHasChannels) {
    const fetched = await guild.channels.fetch().catch(() => null);
    if (fetched) {
      channels = [...fetched.values()].filter(
        (channel): channel is NonThreadGuildBasedChannel => channel !== null,
      );
    }
  }

  const drafts: StackDraft[] = [];
  for (const channel of channels) {
    if (channel.type !== ChannelType.GuildVoice) continue;
    if (channel.parentId !== STACK_VOICE_CATEGORY_ID) continue;
    // Ignora el canal AFK y el canal base `CREAR`.
    if (channel.id === guild.afkChannelId) continue;
    if (channel.name.trim().toLowerCase() === 'crear') continue;

    const humans = [...channel.members.values()].filter((member) => !member.user.bot);
    if (humans.length < 2) continue;

    // Líder: creador del lobby de /buscar-team (si el canal es suyo); en
    // cualquier caso, el primer humano conectado como respaldo.
    const lobby = context.teamLobbies.getByVoiceChannel(channel.id);
    const leaderId = lobby?.creatorId ?? humans[0]?.id ?? null;

    drafts.push({
      id: `voice:${channel.id}`,
      name: channel.name,
      voiceChannelId: channel.id,
      textChannelId: lobby?.textChannelId ?? null,
      leaderId,
      memberIds: new Set(humans.map((member) => member.id)),
      displayNames: new Map(humans.map((member) => [member.id, member.displayName])),
      game: null,
    });
  }
  return drafts;
}

/** b) Grupos en partida desde el snapshot del worker (sin Riot adicional). */
function applyGameSnapshots(
  context: BotContext,
  guild: Guild,
  drafts: StackDraft[],
): void {
  const snapshots: ActiveGameStackSnapshot[] =
    context.teamWorker?.getActiveGameStacks() ?? [];

  for (const snapshot of snapshots) {
    if (snapshot.linkedDiscordIds.length < 2) continue;
    const memberSet = new Set(snapshot.linkedDiscordIds);
    const mode = queueLabel(
      snapshot.gameQueueConfigId ?? undefined,
      snapshot.gameMode ?? undefined,
    );

    // Si ≥ 2 del grupo ya están en la misma sala de voz, se fusiona en ella
    // (un solo stack, sin duplicar integrantes).
    let target: StackDraft | null = null;
    for (const draft of drafts) {
      if (!draft.voiceChannelId) continue;
      let shared = 0;
      for (const id of memberSet) {
        if (draft.memberIds.has(id)) shared += 1;
      }
      if (shared >= 2) {
        target = draft;
        break;
      }
    }

    if (target) {
      for (const id of memberSet) target.memberIds.add(id);
      target.game = {
        queueId: snapshot.gameQueueConfigId,
        mode,
        startMs: snapshot.gameStartMs,
      };
      continue;
    }

    // Grupo en partida suelto (no comparte sala de voz con ningún stack).
    const displayNames = new Map<string, string>();
    for (const id of memberSet) {
      displayNames.set(id, guild.members.cache.get(id)?.displayName ?? 'Miembro');
    }
    drafts.push({
      id: `game:${snapshot.gameId}`,
      name: `Stack ${mode}`,
      voiceChannelId: null,
      textChannelId: null,
      leaderId: snapshot.linkedDiscordIds[0] ?? null,
      memberIds: memberSet,
      displayNames,
      game: {
        queueId: snapshot.gameQueueConfigId,
        mode,
        startMs: snapshot.gameStartMs,
      },
    });
  }
}

function finalizeDraft(draft: StackDraft): ActiveStack {
  const members: StackMember[] = [...draft.memberIds].map((discordId) => ({
    discordId,
    displayName: draft.displayNames.get(discordId) ?? 'Miembro',
  }));
  const maxSlots =
    draft.game && draft.game.queueId === SOLO_DUO_QUEUE_ID
      ? MAX_SLOTS_SOLO_DUO
      : MAX_SLOTS_DEFAULT;
  const currentCount = members.length;
  const startMs = draft.game?.startMs ?? null;
  const gameMinutes =
    startMs !== null && Number.isFinite(startMs)
      ? Math.max(0, Math.floor((Date.now() - startMs) / 60_000))
      : null;

  return {
    id: draft.id,
    name: draft.name,
    voiceChannelId: draft.voiceChannelId,
    textChannelId: draft.textChannelId,
    leaderId: draft.leaderId,
    members,
    status: draft.game ? 'in_game' : 'lobby',
    gameMode: draft.game?.mode ?? null,
    gameMinutes,
    maxSlots,
    currentCount,
    openSlots: Math.max(0, maxSlots - currentCount),
  };
}

// ── Botones de solicitud y aprobación (`stacks_*`) ───────────────────────────

type StackButtonAction =
  | { action: 'join'; stackId: string }
  | { action: 'accept' | 'reject'; requesterId: string; stackId: string };

/**
 * Parsea los customId del flujo de stacks:
 * - `stacks_join:<stackId>` (p. ej. `stacks_join:voice:123` / `stacks_join:game:456`)
 * - `stacks_accept:<requesterId>:<stackId>`
 * - `stacks_reject:<requesterId>:<stackId>`
 */
function parseStackButtonCustomId(customId: string): StackButtonAction | null {
  const parts = customId.split(':');
  const prefix = parts[0];
  if (prefix === 'stacks_join') {
    const stackId = parts.slice(1).join(':');
    return stackId ? { action: 'join', stackId } : null;
  }
  if (prefix === 'stacks_accept' || prefix === 'stacks_reject') {
    const requesterId = parts[1];
    const stackId = parts.slice(2).join(':');
    if (!requesterId || !stackId) return null;
    return {
      action: prefix === 'stacks_accept' ? 'accept' : 'reject',
      requesterId,
      stackId,
    };
  }
  return null;
}

/** Punto de entrada del router global de botones (index.ts) para `stacks_*`. */
export async function handleStacksButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const parsed = parseStackButtonCustomId(interaction.customId);
  if (!parsed) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (parsed.action === 'join') {
    await handleJoinRequest(interaction, context, parsed.stackId);
    return;
  }
  await handleJoinDecision(
    interaction,
    context,
    parsed.requesterId,
    parsed.stackId,
    parsed.action,
  );
}

/** Botón 🙋 del panel /stacks: registra la solicitud y notifica al líder. */
async function handleJoinRequest(
  interaction: ButtonInteraction,
  context: BotContext,
  stackId: string,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'Esto solo puede usarse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const requesterId = interaction.user.id;
  const nowMs = Date.now();
  purgeStaleRequests(nowMs);
  const key = requestKey(requesterId, stackId);

  // Cooldown de 60 s por (requesterId, stackId).
  const cooldownAt = requestCooldowns.get(key);
  if (cooldownAt !== undefined && nowMs - cooldownAt < REQUEST_COOLDOWN_MS) {
    const waitSeconds = Math.ceil((REQUEST_COOLDOWN_MS - (nowMs - cooldownAt)) / 1000);
    await interaction.reply({
      content: `⏳ Ya pediste unirme a este stack hace un momento. Espera ~${waitSeconds}s y vuelve a intentarlo.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const stacks = await listActiveStacks(context, guild);
  const stack = stacks.find((candidate) => candidate.id === stackId);
  if (!stack) {
    await interaction.reply({
      content: '⚠️ Ese stack ya no está activo. Ejecuta `/stacks` de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (stack.members.some((member) => member.discordId === requesterId)) {
    await interaction.reply({
      content: 'ℹ️ Ya eres parte de ese stack.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (stack.openSlots <= 0) {
    await interaction.reply({
      content: '⚠️ Ese stack ya está completo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  pendingRequests.set(key, {
    requesterId,
    stackId,
    stackName: stack.name,
    voiceChannelId: stack.voiceChannelId,
    textChannelId: stack.textChannelId,
    leaderId: stack.leaderId,
    memberIds: stack.members.map((member) => member.discordId),
    createdAt: nowMs,
  });
  requestCooldowns.set(key, nowMs);

  await interaction.reply({
    content: `📨 Solicitud enviada al líder del stack **${stack.name}**. Te avisaremos por DM cuando la revise.`,
    flags: MessageFlags.Ephemeral,
  });

  await notifyLeaderOfRequest(context, guild, key);
}

/**
 * Notifica al líder con los botones ✅/❌: en el canal de texto del lobby
 * (si el stack es un lobby de /buscar-team) o por DM al líder.
 */
async function notifyLeaderOfRequest(
  context: BotContext,
  guild: Guild,
  key: string,
): Promise<void> {
  const request = pendingRequests.get(key);
  if (!request) return;

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle('🙋 Solicitud para unirse a tu stack')
    .setDescription(
      [
        `<@${request.requesterId}> quiere unirse al stack **${escapeMarkdown(request.stackName)}**.`,
        '',
        '¿Lo dejas entrar?',
      ].join('\n'),
    )
    .setFooter({ text: 'Solo el líder o los miembros del stack pueden responder' })
    .setTimestamp(new Date());

  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`stacks_accept:${request.requesterId}:${request.stackId}`)
        .setLabel('Aceptar')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`stacks_reject:${request.requesterId}:${request.stackId}`)
        .setLabel('Rechazar')
        .setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
    ),
  ];

  // 1) Canal de texto del lobby de /buscar-team (si existe).
  if (request.textChannelId) {
    try {
      const channel = await guild.channels.fetch(request.textChannelId);
      if (channel && channel.isSendable()) {
        await channel.send({
          content: request.leaderId ? `<@${request.leaderId}>` : undefined,
          embeds: [embed],
          components,
          allowedMentions: request.leaderId ? { users: [request.leaderId] } : undefined,
        });
        return;
      }
    } catch (error) {
      logger.warn('No se pudo notificar la solicitud en el canal del lobby', {
        stackId: request.stackId,
        error,
      });
    }
  }

  // 2) DM al líder (fallback). Si tiene los DMs cerrados, queda en WARN.
  if (request.leaderId) {
    const leader = await context.client.users.fetch(request.leaderId).catch(() => null);
    if (leader) {
      try {
        await leader.send({ embeds: [embed], components });
        logger.info('Solicitud de stack notificada por DM al líder', {
          leaderId: request.leaderId,
          stackId: request.stackId,
        });
        return;
      } catch (error) {
        logger.warn('No se pudo enviar el DM de solicitud de stack (¿DMs cerrados?)', {
          leaderId: request.leaderId,
          error,
        });
      }
    }
  }

  logger.warn('No se pudo notificar al líder de un stack', {
    stackId: request.stackId,
    leaderId: request.leaderId,
  });
}

/** ✅ Aceptar / ❌ Rechazar: valida líder/miembros y ejecuta la decisión. */
async function handleJoinDecision(
  interaction: ButtonInteraction,
  context: BotContext,
  requesterId: string,
  stackId: string,
  decision: 'accept' | 'reject',
): Promise<void> {
  const guild = interaction.guild;
  const key = requestKey(requesterId, stackId);
  const request = pendingRequests.get(key) ?? null;

  // Stack vivo (si la interacción llega desde el servidor): valida al líder y
  // a los miembros ACTUALES. En DM (el líder responde por privado) no hay
  // guild: se usa el snapshot de la solicitud.
  const stacks = guild ? await listActiveStacks(context, guild) : [];
  const liveStack = stacks.find((candidate) => candidate.id === stackId) ?? null;

  const leaderId = liveStack?.leaderId ?? request?.leaderId ?? null;
  const memberIds = liveStack
    ? liveStack.members.map((member) => member.discordId)
    : request?.memberIds ?? [];

  const userId = interaction.user.id;
  const isLeader = leaderId !== null && userId === leaderId;
  const isMember = memberIds.includes(userId);
  if (!isLeader && !isMember) {
    await interaction.reply({
      content: '⛔ Solo el líder o los miembros actuales de ese stack pueden responder.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  pendingRequests.delete(key);

  const voiceChannelId = liveStack?.voiceChannelId ?? request?.voiceChannelId ?? null;
  let voiceChannel: VoiceChannel | null = null;
  if (voiceChannelId && guild) {
    const fetched = await guild.channels.fetch(voiceChannelId).catch(() => null);
    if (fetched && fetched.type === ChannelType.GuildVoice) voiceChannel = fetched;
  }

  if (decision === 'reject') {
    await interaction.update({
      embeds: [
        decisionEmbed(
          COLORS.neutral,
          `❌ <@${userId}> rechazó la solicitud de <@${requesterId}> para el stack **${escapeMarkdown(
            liveStack?.name ?? request?.stackName ?? '',
          )}**.`,
        ),
      ],
      components: [],
    });
    await notifyRequesterDecision(context, requesterId, 'reject', voiceChannel);
    logger.info('Solicitud de stack rechazada', {
      stackId,
      requesterId,
      deciderId: userId,
    });
    return;
  }

  // Aceptar: si el canal de voz tiene userLimit > 0 y está lleno, súbelo en
  // +1 (hasta 5) y otorga Connect al solicitante.
  if (voiceChannel) {
    try {
      if (
        voiceChannel.userLimit > 0 &&
        voiceChannel.members.size >= voiceChannel.userLimit
      ) {
        const nextLimit = Math.min(voiceChannel.userLimit + 1, MAX_SLOTS_DEFAULT);
        await voiceChannel.setUserLimit(nextLimit);
        logger.info('userLimit del canal de voz elevado tras aceptar', {
          voiceChannelId: voiceChannel.id,
          nextLimit,
        });
      }
      await voiceChannel.permissionOverwrites.edit(requesterId, {
        Connect: true,
      });
    } catch (error) {
      logger.warn('No se pudo ajustar el canal de voz al aceptar una solicitud', {
        voiceChannelId: voiceChannel.id,
        error,
      });
    }
  }

  await interaction.update({
    embeds: [
      decisionEmbed(
        COLORS.win,
        `✅ <@${userId}> aceptó a <@${requesterId}>${
          voiceChannel ? ` — que entre directo: <#${voiceChannel.id}>` : ''
        }.`,
      ),
    ],
    components: [],
  });
  await notifyRequesterDecision(context, requesterId, 'accept', voiceChannel);
  logger.info('Solicitud de stack aceptada', {
    stackId,
    requesterId,
    deciderId: userId,
  });
}

/** Avisa al solicitante por DM (nunca falla: DMs cerrados quedan en WARN). */
async function notifyRequesterDecision(
  context: BotContext,
  requesterId: string,
  decision: 'accept' | 'reject',
  voiceChannel: VoiceChannel | null,
): Promise<void> {
  const text =
    decision === 'accept'
      ? [
          '✅ ¡Te aceptaron en el stack!',
          voiceChannel
            ? `Entra directo: <#${voiceChannel.id}>`
            : 'Tu grupo te está esperando en la partida.',
        ].join('\n')
      : '❌ Tu solicitud para unirte a ese stack fue rechazada. No pasa nada: mira otros grupos con `/stacks`.';

  try {
    const user = await context.client.users.fetch(requesterId);
    await user.send(text);
  } catch (error) {
    logger.warn('No se pudo avisar al solicitante de la decisión (¿DMs cerrados?)', {
      requesterId,
      decision,
      error,
    });
  }
}

function decisionEmbed(color: number, description: string): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle('🙋 Solicitud de unión')
    .setDescription(description)
    .setTimestamp(new Date());
}
