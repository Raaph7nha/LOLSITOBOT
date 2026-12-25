import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type Guild,
  type GuildMember,
  type MessageActionRowComponentBuilder,
  type StringSelectMenuInteraction,
  type TextChannel,
  type VoiceState,
} from 'discord.js';
import {
  CHAT_LIGOLEYEN_CHANNEL_ID,
  COLORS,
  FIXED_LOL_CHANNEL_IDS,
  UNLIMITED_MAX_SLOTS,
  formatCapacity,
  isUnlimitedSlots,
} from '../config/constants.js';
import type { BotContext } from '../types/bot.js';
import type { StackRoom, StackRoomMode } from '../types/app.js';
import { getDiscordErrorCode } from './discordEventService.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/**
 * Salas de voz privadas por solicitud (flujo del canal disparador fijo
 * `1557891661445603428`, override opcional por `VOICE_CREATOR_CHANNEL_ID`):
 * cuando un humano entra al canal disparador, se crea una sala temporal en la
 * categoría fija de LoL, visible pero bloqueada (`@everyone` sin Connect).
 *
 * El líder configura el stack con un panel interactivo (DM; fallback al canal
 * de comandos mencionándolo). En el canal principal
 * `1557880018032402503` (`CHAT_LIGOLEYEN_CHANNEL_ID`, resuelto por ID fijo:
 * caché → fetch, sin búsqueda por nombre ni por env) se publica una tarjeta
 * del grupo activo (líder, modo, integrantes, cupos) con el botón
 * `🙋 Pedir unirme` (customId `stacks_join:voice:<channelId>`, enrutado por el
 * handler global de stacks): el líder aprueba con ✅/❌ y el solicitante
 * recibe Connect + el enlace de la sala. El `announcement_message_id` guardado
 * en `stack_rooms` permite editar ese MISMO mensaje cuando cambia la
 * configuración (evitando spam duplicado).
 *
 * Lifecycle: al vaciarse la sala (temporizador de 30 s o botón 🚪 Cerrar sala,
 * respaldado por el sweeper) se elimina el canal de voz (tolerando
 * 10003/50013), el anuncio del canal principal se edita marcándolo como
 * cerrado con los botones deshabilitados (tolerando 10008) y se borra el
 * registro activo en `stack_rooms`.
 */

/** Categoría fija de voz de LoL donde se crean las salas privadas. */
const STACK_VOICE_CATEGORY_ID = FIXED_LOL_CHANNEL_IDS.voiceCategory;

/** Inactividad mínima antes de borrar una sala (30 s, como los lobbies). */
const STACK_ROOM_IDLE_MS = 30_000;

/** Modos seleccionables en el panel del stack. */
const STACK_ROOM_MODES: readonly StackRoomMode[] = [
  'Ranked Flex',
  'Solo/Dúo',
  'ARAM',
  'Clash / Custom',
  'Amigos / Ilimitado',
];
const DEFAULT_STACK_ROOM_MODE: StackRoomMode = 'Clash / Custom';
const DEFAULT_STACK_ROOM_MAX_SLOTS = 2;

/** Valores de capacidad válidos del panel: 2 (Dúo/SoloQ) y 5 (Flex/Clash 5/5). */
const STACK_ROOM_SLOT_VALUES: readonly string[] = ['2', '5'];
/** Valor especial del selector de capacidad: ∞ Ilimitado (userLimit = 0). */
const UNLIMITED_SLOT_VALUE = 'unlimited';

/**
 * Canal principal donde se publica/actualiza la tarjeta del grupo: ID fijo
 * `1557880018032402503` (resuelto por ID; ya NO se busca por nombre ni por
 * env `CHAT_CHANNEL_ID`).
 */
const STACK_ANNOUNCEMENT_CHANNEL_ID = CHAT_LIGOLEYEN_CHANNEL_ID;

export class StackRoomService {
  /**
   * Registro en memoria de salas privadas conocidas. Se recarga en cada
   * barrido (una consulta), de modo que los reinicios de Render no pierden el
   * conteo: `empty_since` persiste en Neon.
   */
  private readonly stackRoomChannelIds = new Set<string>();
  /** channelId -> conteo de humanos publicado en el último anuncio. */
  private readonly announcedMemberCounts = new Map<string, number>();
  private sweeperTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(private readonly options: { context: BotContext }) {}

  /** voiceStateUpdate: canal disparador -> sala nueva + conteo/anuncio. */
  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const member = newState.member;
    if (!member || member.user.bot) return;

    const newChannel = newState.channel;

    // 1) Humano entrando al canal disparador fijo (y no moviéndose dentro del
    //    mismo canal): crea la sala temporal y lo mueve.
    const creatorChannelId = this.options.context.config.voiceCreatorChannelId;
    if (
      newChannel &&
      newChannel.type === ChannelType.GuildVoice &&
      newChannel.id === creatorChannelId &&
      oldState?.channel?.id !== newChannel.id
    ) {
      await this.createPrivateStackRoom(newChannel.guild, member);
    }

    // 2) Conteo de vacíos + anuncio de salas ya conocidas.
    const oldChannel = oldState?.channel ?? null;
    const affected = new Set<string>();
    if (newChannel && this.stackRoomChannelIds.has(newChannel.id)) affected.add(newChannel.id);
    if (oldChannel && this.stackRoomChannelIds.has(oldChannel.id)) affected.add(oldChannel.id);
    for (const channelId of affected) {
      const channel = newChannel?.id === channelId ? newChannel : oldChannel;
      if (!channel) continue;
      try {
        if (channel.members.size === 0) {
          await this.options.context.database.markStackRoomEmpty(channelId);
        } else {
          await this.options.context.database.clearStackRoomEmpty(channelId);
        }
      } catch (error) {
        logger.warn('No se pudo actualizar empty_since de una sala privada', {
          channelId,
          error,
        });
      }

      // Si cambió el conteo de humanos, se actualiza el anuncio del chat.
      const humanCount = [...channel.members.values()].filter((m) => !m.user.bot).length;
      if (humanCount > 0 && this.announcedMemberCounts.get(channelId) !== humanCount) {
        this.announcedMemberCounts.set(channelId, humanCount);
        void refreshStackAnnouncementById(this.options.context, channelId);
      }
    }
  }

  /** Inicia el barrido: una pasada inmediata al iniciar + cada 30 s. */
  startSweeper(): void {
    if (this.sweeperTimer) return;
    void this.sweepStackRooms();
    this.sweeperTimer = setInterval(() => void this.sweepStackRooms(), STACK_ROOM_IDLE_MS);
    this.sweeperTimer.unref?.();
    logger.info('Sweeper de salas privadas de stack iniciado', {
      intervalMs: STACK_ROOM_IDLE_MS,
    });
  }

  stopSweeper(): void {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
  }

  /**
   * Crea la sala privada en la categoría fija: `@everyone` ve pero no puede
   * conectarse, el creador puede ver/conectarse (la gestiona el bot) y el bot
   * tiene control total. Guarda el stack en `stack_rooms`, envía el panel de
   * configuración y publica la tarjeta del grupo en el canal principal
   * `1557880018032402503`.
   */
  private async createPrivateStackRoom(guild: Guild, member: GuildMember): Promise<void> {
    try {
      const me = guild.members.me;
      const voice = await guild.channels.create({
        name: `🔒 Stack de ${truncate(member.displayName, 60)}`,
        type: ChannelType.GuildVoice,
        parent: STACK_VOICE_CATEGORY_ID,
        permissionOverwrites: [
          // @everyone: ve la sala pero no puede conectarse (solicitud vía anuncio).
          {
            id: guild.roles.everyone.id,
            allow: [PermissionFlagsBits.ViewChannel],
            deny: [PermissionFlagsBits.Connect],
          },
          // Creador: ve y se conecta; la sala la gestiona el bot.
          {
            id: member.id,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
            deny: [PermissionFlagsBits.ManageChannels],
          },
          // Bot: gestión completa (mover, permisos, borrado por el sweeper).
          ...(me
            ? [
                {
                  id: me.id,
                  allow: [
                    PermissionFlagsBits.ViewChannel,
                    PermissionFlagsBits.Connect,
                    PermissionFlagsBits.ManageChannels,
                    PermissionFlagsBits.MoveMembers,
                  ],
                  deny: [],
                },
              ]
            : []),
        ],
      });

      // Mueve al creador a su nueva sala.
      await member.voice?.setChannel(voice).catch(() => undefined);

      await this.options.context.database.createStackRoom({
        channelId: voice.id,
        guildId: guild.id,
        leaderId: member.id,
        mode: DEFAULT_STACK_ROOM_MODE,
        lookingForPlayers: true,
        maxSlots: DEFAULT_STACK_ROOM_MAX_SLOTS,
      });
      this.stackRoomChannelIds.add(voice.id);

      logger.info('Sala privada de stack creada', {
        guildId: guild.id,
        channelId: voice.id,
        leaderId: member.id,
      });

      // Panel de configuración (DM/fallback) + tarjeta inicial en el canal
      // principal en paralelo: menos latencia percibida al crear la sala.
      const sideEffects = await Promise.allSettled([
        this.sendStackRoomPanel(member, voice.id),
        publishStackAnnouncement(this.options.context, guild, voice.id),
      ]);
      for (const effect of sideEffects) {
        if (effect.status === 'rejected') {
          logger.warn('Falló un efecto secundario al crear la sala privada', {
            channelId: voice.id,
            reason: effect.reason,
          });
        }
      }

      // Semilla del conteo publicado (el creador ya está dentro).
      const humanCount = [...voice.members.values()].filter((m) => !m.user.bot).length;
      this.announcedMemberCounts.set(voice.id, humanCount);
    } catch (error) {
      logger.warn('No se pudo crear la sala privada de stack', {
        guildId: guild.id,
        leaderId: member.id,
        error,
      });
    }
  }

  /**
   * Envía el panel de configuración del stack al creador: primero por DM; si
   * falla (p. ej. 50007 con DMs cerrados), al canal de comandos
   * (`bot_channels` -> `comandos_bot`, o DISCORD_CHANNEL_ID) mencionándolo.
   */
  private async sendStackRoomPanel(member: GuildMember, channelId: string): Promise<void> {
    const room = await this.options.context.database.getStackRoom(channelId);
    if (!room) return;
    const panel = buildStackRoomPanel(room);

    // 1) DM al creador.
    try {
      const dm = await member.createDM();
      await dm.send(panel);
      logger.info('Panel de sala privada enviado por DM', {
        channelId,
        leaderId: member.id,
      });
      return;
    } catch (error) {
      logger.warn('No se pudo enviar el DM del panel de sala privada; se usará el canal de comandos', {
        channelId,
        leaderId: member.id,
        error,
      });
    }

    // 2) Fallback: canal de comandos, mencionando al líder.
    try {
      const context = this.options.context;
      const configured = await context.database.getBotChannel('comandos_bot').catch(() => null);
      const targetChannelId = configured?.channelId ?? context.config.discordChannelId;
      const channel = await context.client.channels.fetch(targetChannelId).catch(() => null);
      if (channel && channel.isSendable()) {
        await channel.send({
          content: `<@${member.id}>`,
          embeds: panel.embeds,
          components: panel.components,
          allowedMentions: { users: [member.id] },
        });
        logger.info('Panel de sala privada publicado en el canal de comandos (fallback)', {
          channelId,
          leaderId: member.id,
        });
      }
    } catch (error) {
      logger.warn('No se pudo publicar el panel de sala privada en el canal de comandos', {
        channelId,
        error,
      });
    }
  }

  /**
   * Barrido: recarga el registro en memoria (los reinicios de Render no pierden
   * el conteo; `empty_since` persiste en Neon) y cierra las salas vacías ≥ 30 s
   * (canal + anuncio + fila). Si el canal fue borrado a mano, también se limpia.
   */
  private async sweepStackRooms(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const db = this.options.context.database;

      // Registro en memoria (una consulta por barrido).
      try {
        const allRooms = await db.listStackRooms();
        for (const room of allRooms) this.stackRoomChannelIds.add(room.channelId);
      } catch (error) {
        logger.warn('No se pudo recargar el registro de salas privadas', { error });
      }

      const idleRooms = await db.listStackRoomsIdle(STACK_ROOM_IDLE_MS);
      for (const room of idleRooms) {
        try {
          const guild =
            this.options.context.client.guilds.cache.get(room.guildId) ??
            (await this.options.context.client.guilds.fetch(room.guildId).catch(() => null));
          const channel =
            guild &&
            (guild.channels.cache.get(room.channelId) ??
              (await guild.channels.fetch(room.channelId).catch(() => null)));

          if (channel && channel.type === ChannelType.GuildVoice && channel.members.size > 0) {
            // Volvió a entrar alguien: se reinicia el contador.
            await db.clearStackRoomEmpty(room.channelId).catch(() => undefined);
            continue;
          }

          // Vacía ≥ 30 s (o canal ya inexistente): canal + anuncio + registro.
          const closed = await closeStackRoom(
            this.options.context,
            room,
            'LOLSITO: sala privada de stack vacía 30 s',
          );
          if (closed) {
            this.stackRoomChannelIds.delete(room.channelId);
            this.announcedMemberCounts.delete(room.channelId);
            logger.info('Sala privada de stack eliminada (vacía 30 s)', {
              channelId: room.channelId,
              leaderId: room.leaderId,
            });
          }
        } catch (error) {
          logger.warn('Falló el barrido de una sala privada; se reintentará', {
            channelId: room.channelId,
            error,
          });
        }
      }
    } catch (error) {
      logger.error('Falló el barrido de salas privadas de stack', { error });
    } finally {
      this.sweeping = false;
    }
  }
}

/**
 * Router global de `interactionCreate` (selects `stackroom_mode/slots/
 * looking:<channelId>`). Solo el líder configura; cada selección se aplica al
 * instante (BD + nombre/userLimit del canal) y se refleja en `/stacks` y en el
 * anuncio del canal principal `1557880018032402503` (se edita el mensaje
 * guardado, sin spam duplicado).
 */
export async function handleStackRoomSelect(
  interaction: StringSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  // CustomId exacto de los 3 menús del panel (2 segmentos):
  // `stackroom_mode:<channelId>`, `stackroom_slots:<channelId>` y
  // `stackroom_looking:<channelId>`. La acción viaja en el primer segmento.
  const [head, channelId] = interaction.customId.split(':');
  const kind =
    head === 'stackroom_mode'
      ? 'mode'
      : head === 'stackroom_slots'
        ? 'slots'
        : head === 'stackroom_looking'
          ? 'looking'
          : null;
  if (!kind || !channelId) {
    await interaction.reply({ content: 'Menú no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  let room: StackRoom | null;
  try {
    room = await context.database.getStackRoom(channelId);
  } catch (error) {
    logger.warn('No se pudo leer la sala privada del panel', { channelId, error });
    await interaction.reply({
      content: '⚠️ No pude leer la configuración de la sala. Inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!room) {
    await interaction.update({ content: '🔒 Esta sala ya no existe.', embeds: [], components: [] });
    return;
  }

  // Solo el líder puede configurar su sala.
  if (room.leaderId !== interaction.user.id) {
    await interaction.reply({
      content: '⛔ Solo el líder de la sala puede configurar esta sala.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const value = interaction.values[0];
  if (!value) {
    await interaction.reply({ content: 'No recibí ninguna opción.', flags: MessageFlags.Ephemeral });
    return;
  }

  const updated: StackRoom = { ...room };
  if (kind === 'mode') {
    if (!STACK_ROOM_MODES.includes(value as StackRoomMode)) {
      await interaction.reply({ content: 'Modo no reconocido.', flags: MessageFlags.Ephemeral });
      return;
    }
    updated.mode = value as StackRoomMode;
    // El modo «Amigos / Ilimitado» fija la capacidad ilimitada (userLimit = 0).
    if (updated.mode === 'Amigos / Ilimitado') {
      updated.maxSlots = UNLIMITED_MAX_SLOTS;
    }
  } else if (kind === 'slots') {
    if (value === 'closed') {
      updated.status = 'closed';
      updated.lookingForPlayers = false;
    } else if (value === UNLIMITED_SLOT_VALUE) {
      // ∞ Ilimitado — Amigos: userLimit = 0 en el canal de voz.
      updated.maxSlots = UNLIMITED_MAX_SLOTS;
      updated.status = 'open';
      updated.lookingForPlayers = true;
    } else if (STACK_ROOM_SLOT_VALUES.includes(value)) {
      updated.maxSlots = Number(value);
      updated.status = 'open';
      updated.lookingForPlayers = true;
    } else {
      await interaction.reply({ content: 'Capacidad no reconocida.', flags: MessageFlags.Ephemeral });
      return;
    }
  } else if (kind === 'looking') {
    if (value === 'yes') {
      updated.status = 'open';
      updated.lookingForPlayers = true;
    } else if (value === 'no') {
      updated.status = 'closed';
      updated.lookingForPlayers = false;
    } else {
      await interaction.reply({ content: 'Opción no reconocida.', flags: MessageFlags.Ephemeral });
      return;
    }
  } else {
    await interaction.reply({ content: 'Menú no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  // 1) Respuesta inmediata: el líder ve su selección aplicada al instante
  //    (antes el panel se actualizaba al final, tras 3 operaciones en cadena).
  await interaction.update(buildStackRoomPanel(updated));

  // 2) Guardado en Neon + edición del canal de voz + sincronización de la
  //    tarjeta del canal principal en paralelo (Promise.allSettled): ninguno
  //    bloquea la respuesta; los fallos quedan en WARN sin romper el panel.
  const effects = await Promise.allSettled([
    context.database.updateStackRoomConfig(room.channelId, {
      mode: updated.mode,
      lookingForPlayers: updated.lookingForPlayers,
      maxSlots: updated.maxSlots,
      status: updated.status,
    }),
    applyStackRoomToChannel(context, updated),
    refreshStackAnnouncement(context, updated),
  ]);
  for (const effect of effects) {
    if (effect.status === 'rejected') {
      logger.warn('Falló un efecto secundario al configurar la sala privada', {
        channelId: room.channelId,
        reason: effect.reason,
      });
    }
  }
  logger.info('Sala privada de stack configurada', {
    channelId: room.channelId,
    leaderId: room.leaderId,
    mode: updated.mode,
    maxSlots: updated.maxSlots,
    looking: updated.lookingForPlayers,
  });
}

/**
 * Router global de `interactionCreate` (botón 🚪 `stackroom_close:<channelId>`
 * del panel de configuración). Solo el líder puede cerrarla; elimina el canal
 * de voz (10003/50013 tolerados), marca el anuncio del canal principal como
 * cerrado con los botones deshabilitados (10008 tolerado) y borra el registro
 * activo en Neon.
 */
export async function handleStackRoomClose(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const channelId = interaction.customId.split(':')[1];
  if (!channelId) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  const room = await context.database.getStackRoom(channelId);
  if (!room) {
    await interaction.update({
      content: '🔒 Esta sala ya no existe.',
      embeds: [],
      components: [],
    });
    return;
  }
  if (room.leaderId !== interaction.user.id) {
    await interaction.reply({
      content: '⛔ Solo el líder puede cerrar su sala.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await closeStackRoom(context, room, 'LOLSITO: sala cerrada por el líder');
  await interaction.update({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.neutral)
        .setTitle('🔒 Sala cerrada')
        .setDescription('La sala y su anuncio fueron eliminados.')
        .setTimestamp(new Date()),
    ],
    components: [],
  });
  logger.info('Sala privada de stack cerrada desde el botón', {
    channelId: room.channelId,
    leaderId: room.leaderId,
  });
}

/**
 * Cierra una sala de stack: borra el canal de voz temporal (tolerando 10003
 * Unknown Channel / 50013 Missing Permissions), edita el anuncio del canal
 * principal marcándolo como cerrado con los botones deshabilitados (tolerando
 * 10008 Unknown Message) y borra el registro activo en Neon. Nunca lanza;
 * devuelve false si el canal no pudo borrarse (se conserva el registro para
 * reintentar en el próximo barrido).
 */
async function closeStackRoom(
  context: BotContext,
  room: StackRoom,
  deleteReason: string,
): Promise<boolean> {
  let channelStepOk = true;

  // 1) Canal de voz temporal.
  try {
    const guild =
      context.client.guilds.cache.get(room.guildId) ??
      (await context.client.guilds.fetch(room.guildId).catch(() => null));
    const channel =
      guild &&
      (guild.channels.cache.get(room.channelId) ??
        (await guild.channels.fetch(room.channelId).catch(() => null)));
    if (channel && channel.type === ChannelType.GuildVoice) {
      try {
        await channel.delete(deleteReason);
      } catch (error) {
        const code = getDiscordErrorCode(error);
        if (code === 10003 || code === 50013) {
          logger.warn('El canal de la sala ya no existe o sin permisos para borrarlo', {
            channelId: room.channelId,
            code,
          });
        } else {
          channelStepOk = false;
          logger.warn('No se pudo borrar el canal de la sala privada', {
            channelId: room.channelId,
            error,
          });
        }
      }
    }
  } catch (error) {
    logger.warn('No se pudo resolver el canal de la sala al cerrar', {
      channelId: room.channelId,
      error,
    });
  }

  // 2) Anuncio del canal principal: se edita marcando la sala como cerrada y
  //    deshabilitando los botones (10008: el anuncio ya no existe).
  if (room.announcementChannelId && room.announcementMessageId) {
    try {
      const channel = await context.client.channels
        .fetch(room.announcementChannelId)
        .catch(() => null);
      if (channel && channel.isSendable()) {
        const message = await channel.messages.fetch(room.announcementMessageId);
        await message.edit({
          embeds: [
            new EmbedBuilder()
              .setColor(COLORS.neutral)
              .setTitle('🔒 Sala cerrada')
              .setDescription('La sala ya no existe; el anuncio fue deshabilitado.')
              .setTimestamp(new Date()),
          ],
          components: [],
        });
      }
    } catch (error) {
      const code = getDiscordErrorCode(error);
      if (code !== 10008) {
        logger.warn('No se pudo marcar el anuncio del stack como cerrado', {
          channelId: room.channelId,
          code,
          error,
        });
      }
    }
  }

  // 3) Registro activo en Neon (se conserva si el canal falló, para reintentar).
  if (!channelStepOk) {
    logger.warn('Se conserva el registro de la sala para reintentar el cierre', {
      channelId: room.channelId,
    });
    return false;
  }
  await context.database.deleteStackRoom(room.channelId).catch(() => undefined);
  return true;
}

/**
 * Resuelve el canal principal de anuncios (`1557880018032402503`, ID fijo):
 * caché → `guild.channels.fetch`. Ya NO se busca por nombre ni por env.
 * Devuelve null solo si el canal no existe (el llamador loguea el error).
 */
async function resolveChatChannel(guild: Guild): Promise<TextChannel | null> {
  const cached = guild.channels.cache.get(STACK_ANNOUNCEMENT_CHANNEL_ID);
  if (cached && cached.type === ChannelType.GuildText) return cached;
  const fetched = await guild
    .channels.fetch(STACK_ANNOUNCEMENT_CHANNEL_ID)
    .catch(() => null);
  return fetched && fetched.type === ChannelType.GuildText ? fetched : null;
}

/** ¿El bot puede anunciar en el canal? (SendMessages + EmbedLinks). */
function canBotAnnounceIn(channel: TextChannel, guild: Guild): boolean {
  const me = guild.members.me;
  if (!me) return false;
  const permissions = channel.permissionsFor(me);
  return Boolean(
    permissions?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]),
  );
}

/**
 * Publica la tarjeta del grupo activo en el canal principal
 * `1557880018032402503` (líder, modo, integrantes, cupos + botón
 * `🙋 Pedir unirme` enrutado por `stacks_join`) y guarda
 * `announcement_channel_id`/`announcement_message_id` en `stack_rooms` para
 * editar ese MISMO mensaje cuando cambie la configuración.
 */
async function publishStackAnnouncement(
  context: BotContext,
  guild: Guild,
  voiceChannelId: string,
): Promise<void> {
  try {
    const room = await context.database.getStackRoom(voiceChannelId);
    if (!room) return;
    const chatChannel = await resolveChatChannel(guild);
    if (!chatChannel) {
      // Bloqueante real: el canal principal no existe (ID fijo).
      logger.error('El canal principal de anuncios no existe; no se pudo publicar el anuncio del stack', {
        guildId: guild.id,
        channelId: STACK_ANNOUNCEMENT_CHANNEL_ID,
      });
      return;
    }
    if (!canBotAnnounceIn(chatChannel, guild)) {
      logger.error(
        'El bot no tiene SendMessages/EmbedLinks en el canal principal; no se pudo publicar el anuncio del stack',
        {
          guildId: guild.id,
          channelId: chatChannel.id,
        },
      );
      return;
    }
    const voice =
      guild.channels.cache.get(voiceChannelId) ??
      (await guild.channels.fetch(voiceChannelId).catch(() => null));
    if (!voice || voice.type !== ChannelType.GuildVoice) return;

    const memberIds = [...voice.members.values()]
      .filter((m) => !m.user.bot)
      .map((m) => m.id);
    const leaderName = await resolveDisplayName(guild, room.leaderId);

    const message = await chatChannel.send({
      embeds: [buildStackAnnouncementEmbed(room, memberIds, leaderName)],
      components: buildStackAnnouncementComponents(room, memberIds),
    });
    await context.database.setStackRoomAnnouncement(voiceChannelId, chatChannel.id, message.id);
    logger.info('Anuncio de stack publicado en el canal principal', {
      voiceChannelId,
      announcementChannelId: chatChannel.id,
      announcementMessageId: message.id,
    });
  } catch (error) {
    logger.warn('No se pudo publicar el anuncio del stack', { voiceChannelId, error });
  }
}

/**
 * Actualiza el anuncio del canal principal `1557880018032402503` (configuración
 * o conteo cambiaron) editando el MISMO mensaje guardado
 * (`announcement_message_id`), evitando spam duplicado. Si el anuncio guardado
 * apunta a un canal distinto al principal (salas creadas antes del fix), el
 * mensaje ya no existe, o la sala nunca anunció, se re-publica en el canal
 * principal y el mensaje viejo se borra best-effort.
 */
async function refreshStackAnnouncement(context: BotContext, room: StackRoom): Promise<void> {
  try {
    const guild = context.client.guilds.cache.get(room.guildId);
    if (!guild) return;
    const voice =
      guild.channels.cache.get(room.channelId) ??
      (await guild.channels.fetch(room.channelId).catch(() => null));
    if (!voice || voice.type !== ChannelType.GuildVoice) return;

    const memberIds = [...voice.members.values()]
      .filter((m) => !m.user.bot)
      .map((m) => m.id);
    const leaderName = await resolveDisplayName(guild, room.leaderId);

    // 1) Anuncio guardado útil y ya en el canal principal: solo éditalo.
    if (
      room.announcementChannelId === STACK_ANNOUNCEMENT_CHANNEL_ID &&
      room.announcementMessageId
    ) {
      const channel = await context.client.channels
        .fetch(room.announcementChannelId)
        .catch(() => null);
      if (channel && channel.isSendable()) {
        const message = await channel.messages
          .fetch(room.announcementMessageId)
          .catch(() => null);
        if (message) {
          await message.edit({
            embeds: [buildStackAnnouncementEmbed(room, memberIds, leaderName)],
            components: buildStackAnnouncementComponents(room, memberIds),
          });
          return;
        }
      }
    }

    // 2) Re-publicación en el canal principal (anuncio viejo en otro canal,
    //    mensaje borrado o sala sin anuncio previo).
    const chatChannel = await resolveChatChannel(guild);
    if (!chatChannel) {
      logger.error(
        'El canal principal de anuncios no existe; no se pudo actualizar el anuncio del stack',
        {
          guildId: guild.id,
          channelId: STACK_ANNOUNCEMENT_CHANNEL_ID,
        },
      );
      return;
    }
    if (!canBotAnnounceIn(chatChannel, guild)) {
      logger.error(
        'El bot no tiene SendMessages/EmbedLinks en el canal principal; no se pudo actualizar el anuncio del stack',
        {
          guildId: guild.id,
          channelId: chatChannel.id,
        },
      );
      return;
    }

    const message = await chatChannel.send({
      embeds: [buildStackAnnouncementEmbed(room, memberIds, leaderName)],
      components: buildStackAnnouncementComponents(room, memberIds),
    });
    await context.database.setStackRoomAnnouncement(room.channelId, chatChannel.id, message.id);

    // Limpieza best-effort del anuncio viejo (estaba en otro canal): evita
    // tarjetas duplicadas tras la migración al canal principal.
    if (
      room.announcementChannelId &&
      room.announcementMessageId &&
      room.announcementChannelId !== chatChannel.id
    ) {
      try {
        const oldChannel = await context.client.channels
          .fetch(room.announcementChannelId)
          .catch(() => null);
        if (oldChannel && oldChannel.isSendable()) {
          const oldMessage = await oldChannel.messages
            .fetch(room.announcementMessageId)
            .catch(() => null);
          await oldMessage?.delete().catch(() => undefined);
        }
      } catch {
        // 10008 u otros: el anuncio viejo ya no existe; nada que limpiar.
      }
    }

    logger.info('Anuncio de stack re-publicado en el canal principal', {
      voiceChannelId: room.channelId,
      announcementChannelId: chatChannel.id,
      announcementMessageId: message.id,
    });
  } catch (error) {
    logger.warn('No se pudo actualizar el anuncio del stack', {
      voiceChannelId: room.channelId,
      error,
    });
  }
}

/**
 * Lee la sala y actualiza su anuncio del canal principal (cambio de conteo de
 * miembros). También lo invoca el flujo de aprobación de `stackService` para
 * sincronizar el conteo tras aceptar a un solicitante (no-op si la sala no
 * está registrada en `stack_rooms`).
 */
export async function refreshStackAnnouncementById(
  context: BotContext,
  channelId: string,
): Promise<void> {
  try {
    const room = await context.database.getStackRoom(channelId);
    if (!room) return;
    await refreshStackAnnouncement(context, room);
  } catch (error) {
    logger.warn('No se pudo refrescar el anuncio del stack', { channelId, error });
  }
}

/** Embed + selects + botón 🚪 del panel de configuración del stack. */
function buildStackRoomPanel(room: StackRoom): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const recruiting = room.status === 'open' && room.lookingForPlayers;
  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('🔒 Configuración de tu sala privada')
    .setDescription(
      [
        'Elige modo, capacidad y búsqueda en los menús: **se aplica al instante**.',
        '',
        `🎮 Modo: **${room.mode}**`,
        `👥 Capacidad: **${recruiting ? formatCapacity(room.maxSlots) : 'Cerrado'}**`,
        `🔍 ¿Busca gente?: **${room.lookingForPlayers ? 'Sí' : 'No'}**`,
        '',
        recruiting
          ? 'Mientras busques gente, la sala aparece en `/stacks` con 🔒 y su tarjeta se publica en el canal principal: los demás piden unirse y tú apruebas.'
          : 'La sala no aparece en `/stacks` ni se publica en el chat mientras no busque gente.',
      ].join('\n'),
    )
    .setFooter({ text: 'Solo el líder puede configurar esta sala' })
    .setTimestamp(new Date());

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`stackroom_mode:${room.channelId}`)
        .setPlaceholder('Modo de juego…')
        .addOptions(STACK_ROOM_MODES.map((mode) => ({ label: mode, value: mode }))),
    ),
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`stackroom_slots:${room.channelId}`)
        .setPlaceholder('Capacidad…')
        .addOptions([
          { label: '2 · Dúo / SoloQ', value: '2' },
          { label: '5 · Flex / Clash (5/5)', value: '5' },
          { label: '∞ Ilimitado — Amigos', value: UNLIMITED_SLOT_VALUE },
          { label: 'Cerrado', value: 'closed' },
        ]),
    ),
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`stackroom_looking:${room.channelId}`)
        .setPlaceholder('¿Busca gente?…')
        .addOptions([
          { label: 'Sí', value: 'yes' },
          { label: 'No', value: 'no' },
        ]),
    ),
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`stackroom_close:${room.channelId}`)
        .setLabel('Cerrar sala')
        .setEmoji('🚪')
        .setStyle(ButtonStyle.Danger),
    ),
  ];

  return { embeds: [embed], components };
}

/** Tarjeta del grupo activo publicada en el canal principal `1557880018032402503`. */
function buildStackAnnouncementEmbed(
  room: StackRoom,
  memberIds: readonly string[],
  leaderName: string,
): EmbedBuilder {
  const recruiting = room.status === 'open' && room.lookingForPlayers;
  const unlimited = isUnlimitedSlots(room.maxSlots);
  const openSlotsText = !recruiting
    ? '0'
    : unlimited
      ? '∞'
      : String(Math.max(0, room.maxSlots - memberIds.length));
  const memberList =
    memberIds.length > 0
      ? memberIds.map((id) => `<@${id}>`).join(' ')
      : '_Nadie aún. ¡Sé el primero!_';
  return new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(`🔒 Stack activo · ${room.mode}`)
    .setDescription(
      [
        `🔊 Sala: <#${room.channelId}>`,
        `👑 Líder: **${leaderName}** (<@${room.leaderId}>)`,
        `👥 Integrantes (${memberIds.length}/${formatCapacity(room.maxSlots)}): ${memberList}`,
        `🎯 Cupos libres: **${openSlotsText}**`,
        `🔍 Busca gente: **${room.lookingForPlayers ? 'Sí' : 'No'}**`,
        '',
        recruiting
          ? '¿Te quieres unir? Pulsa **🙋 Pedir unirme**; el líder aprobará con ✅/❌ y entrarás al instante al canal de voz.'
          : 'La sala no acepta nuevas solicitudes en este momento.',
      ].join('\n'),
    )
    .setFooter({ text: 'LOLSITO · stacks del servidor' })
    .setTimestamp(new Date());
}

/** Botón `🙋 Pedir unirme` (solo si la sala recluta y tiene cupos libres). */
function buildStackAnnouncementComponents(
  room: StackRoom,
  memberIds: readonly string[],
): ActionRowBuilder<ButtonBuilder>[] {
  const recruiting = room.status === 'open' && room.lookingForPlayers;
  if (!recruiting) return [];
  // Ilimitado (∞): siempre hay cupo; si no, el botón solo con plazas libres.
  if (!isUnlimitedSlots(room.maxSlots) && memberIds.length >= room.maxSlots) return [];
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`stacks_join:voice:${room.channelId}`)
        .setLabel('Pedir unirme')
        .setEmoji('🙋')
        .setStyle(ButtonStyle.Primary),
    ),
  ];
}

/** Aplica la configuración a la sala de voz: nombre y userLimit. */
async function applyStackRoomToChannel(context: BotContext, room: StackRoom): Promise<void> {
  try {
    const guild = context.client.guilds.cache.get(room.guildId);
    if (!guild) return;
    const channel = guild.channels.cache.get(room.channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) return;

    const leaderName = await resolveDisplayName(guild, room.leaderId);
    const recruiting = room.status === 'open' && room.lookingForPlayers;
    const capacityText = isUnlimitedSlots(room.maxSlots) ? '∞' : `${room.maxSlots}p`;
    const name = recruiting
      ? truncate(`🔒 Stack de ${leaderName} · ${room.mode} · ${capacityText}`, 100)
      : truncate(`🔒 Privado · ${leaderName}`, 100);
    await channel.setName(name);
    // Al reclutar, userLimit = capacidad configurada (0 = ∞ ilimitado); al
    // cerrar, sin límite (Connect de @everyone ya está denegado).
    await channel.setUserLimit(recruiting ? room.maxSlots : 0);
  } catch (error) {
    logger.warn('No se pudo aplicar la configuración a la sala privada', {
      channelId: room.channelId,
      error,
    });
  }
}

/** Nombre visible de un miembro (caché → fetch puntual). */
async function resolveDisplayName(guild: Guild, userId: string): Promise<string> {
  const cached = guild.members.cache.get(userId);
  if (cached) return cached.displayName;
  const member = await guild.members.fetch(userId).catch(() => null);
  return member?.displayName ?? 'Jugador';
}
