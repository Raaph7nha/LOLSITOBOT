import {
  ActionRowBuilder,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type Guild,
  type GuildMember,
  type StringSelectMenuInteraction,
  type VoiceState,
} from 'discord.js';
import { COLORS, FIXED_LOL_CHANNEL_IDS } from '../config/constants.js';
import type { BotContext } from '../types/bot.js';
import type { StackRoom, StackRoomMode } from '../types/app.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/**
 * Salas de voz privadas por solicitud (flujo `CREAR`): cuando un humano entra
 * a `CREAR`, se crea una sala temporal en la categoría fija de LoL, visible
 * pero bloqueada (`@everyone` sin Connect). El líder configura el stack con
 * un panel interactivo (DM; fallback al canal de comandos mencionándolo) y la
 * sala aparece en `/stacks` con 🔒: los demás piden unirse y el líder aprueba
 * con ✅/❌ (flujo de `stackService`, que otorga Connect y notifica el canal).
 *
 * Lifecycle: las salas vacías ≥ 30 s se borran con su sweeper propio (fila en
 * `stack_rooms` + canal), con el mismo patrón que los canales de `/buscar-team`.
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
];
const DEFAULT_STACK_ROOM_MODE: StackRoomMode = 'Clash / Custom';
const DEFAULT_STACK_ROOM_MAX_SLOTS = 2;

/** Valores de cupos válidos del panel (1-4). */
const STACK_ROOM_SLOT_VALUES: readonly string[] = ['1', '2', '3', '4'];

export class StackRoomService {
  /**
   * Registro en memoria de salas privadas conocidas. Se recarga en cada
   * barrido (una consulta), de modo que los reinicios de Render no pierden el
   * conteo: `empty_since` persiste en Neon.
   */
  private readonly stackRoomChannelIds = new Set<string>();
  private sweeperTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(private readonly options: { context: BotContext }) {}

  /** voiceStateUpdate: entrada a `CREAR` -> sala nueva + conteo de vacíos. */
  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const member = newState.member;
    if (!member || member.user.bot) return;

    const newChannel = newState.channel;

    // 1) Humano entrando a `CREAR` (y no moviéndose dentro del mismo canal):
    //    crea la sala privada y lo mueve.
    if (
      newChannel &&
      newChannel.type === ChannelType.GuildVoice &&
      newChannel.name.trim().toLowerCase() === 'crear' &&
      oldState?.channel?.id !== newChannel.id
    ) {
      await this.createPrivateStackRoom(newChannel.guild, member);
    }

    // 2) Conteo de vacíos de salas ya conocidas (marca/limpia `empty_since`).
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
   * tiene control total. Guarda el stack en `stack_rooms` y envía el panel.
   */
  private async createPrivateStackRoom(guild: Guild, member: GuildMember): Promise<void> {
    try {
      const me = guild.members.me;
      const voice = await guild.channels.create({
        name: `🔒 Stack de ${truncate(member.displayName, 60)}`,
        type: ChannelType.GuildVoice,
        parent: STACK_VOICE_CATEGORY_ID,
        permissionOverwrites: [
          // @everyone: ve la sala pero no puede conectarse (solicitud vía /stacks).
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

      await this.sendStackRoomPanel(member, voice.id);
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
   * el conteo; `empty_since` persiste en Neon) y borra las salas vacías ≥ 30 s
   * (canal + fila). Si el canal fue borrado a mano, solo se limpia la fila.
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

          if (!channel || channel.type !== ChannelType.GuildVoice) {
            // Canal ya no existe (o no es de voz): se limpia solo la fila.
            await db.deleteStackRoom(room.channelId);
            this.stackRoomChannelIds.delete(room.channelId);
            continue;
          }
          if (channel.members.size > 0) {
            // Volvió a entrar alguien: se reinicia el contador.
            await db.clearStackRoomEmpty(room.channelId).catch(() => undefined);
            continue;
          }

          try {
            await channel.delete('LOLSITO: sala privada de stack vacía 30 s');
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const tolerable =
              /Unknown (Channel|Guild)/i.test(message) || /Missing Permissions/i.test(message);
            if (!tolerable) {
              logger.warn('No se pudo borrar la sala privada; se reintentará', {
                channelId: room.channelId,
                error,
              });
              continue; // se conserva la fila para el próximo barrido
            }
            logger.warn('Sala privada ya no existe o sin permisos; se limpia el registro', {
              channelId: room.channelId,
              error,
            });
          }
          await db.deleteStackRoom(room.channelId);
          this.stackRoomChannelIds.delete(room.channelId);
          logger.info('Sala privada de stack eliminada (vacía 30 s)', {
            channelId: room.channelId,
            leaderId: room.leaderId,
          });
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
 * instante (BD + nombre/userLimit del canal) y se refleja en `/stacks`.
 */
export async function handleStackRoomSelect(
  interaction: StringSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  const [, kind, channelId] = interaction.customId.split(':');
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
  } else if (kind === 'slots') {
    if (value === 'closed') {
      updated.status = 'closed';
      updated.lookingForPlayers = false;
    } else if (STACK_ROOM_SLOT_VALUES.includes(value)) {
      updated.maxSlots = Number(value);
      updated.status = 'open';
      updated.lookingForPlayers = true;
    } else {
      await interaction.reply({ content: 'Cupos no reconocidos.', flags: MessageFlags.Ephemeral });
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

  try {
    await context.database.updateStackRoomConfig(room.channelId, {
      mode: updated.mode,
      lookingForPlayers: updated.lookingForPlayers,
      maxSlots: updated.maxSlots,
      status: updated.status,
    });
  } catch (error) {
    logger.warn('No se pudo guardar la configuración de la sala privada', {
      channelId: room.channelId,
      error,
    });
    await interaction.reply({
      content: '⚠️ No pude guardar la configuración. Inténtalo de nuevo.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await applyStackRoomToChannel(context, updated);
  await interaction.update(buildStackRoomPanel(updated));
  logger.info('Sala privada de stack configurada', {
    channelId: room.channelId,
    leaderId: room.leaderId,
    mode: updated.mode,
    maxSlots: updated.maxSlots,
    looking: updated.lookingForPlayers,
  });
}

/** Embed + selects del panel de configuración (el embed muestra el estado actual). */
function buildStackRoomPanel(room: StackRoom): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<StringSelectMenuBuilder>[];
} {
  const recruiting = room.status === 'open' && room.lookingForPlayers;
  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('🔒 Configuración de tu sala privada')
    .setDescription(
      [
        'Elige modo, cupos y búsqueda en los menús: **se aplica al instante**.',
        '',
        `🎮 Modo: **${room.mode}**`,
        `👥 Cupos buscados: **${recruiting ? String(room.maxSlots) : 'Cerrado'}**`,
        `🔍 ¿Busca gente?: **${room.lookingForPlayers ? 'Sí' : 'No'}**`,
        '',
        recruiting
          ? 'Mientras busques gente, la sala aparece en `/stacks` con 🔒: los demás piden unirse y tú apruebas.'
          : 'La sala no aparece en `/stacks` mientras no busque gente.',
      ].join('\n'),
    )
    .setFooter({ text: 'Solo el líder puede configurar esta sala' })
    .setTimestamp(new Date());

  const components: ActionRowBuilder<StringSelectMenuBuilder>[] = [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`stackroom_mode:${room.channelId}`)
        .setPlaceholder('Modo de juego…')
        .addOptions(STACK_ROOM_MODES.map((mode) => ({ label: mode, value: mode }))),
    ),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`stackroom_slots:${room.channelId}`)
        .setPlaceholder('Cupos buscados…')
        .addOptions([
          { label: '1', value: '1' },
          { label: '2', value: '2' },
          { label: '3', value: '3' },
          { label: '4', value: '4' },
          { label: 'Cerrado', value: 'closed' },
        ]),
    ),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`stackroom_looking:${room.channelId}`)
        .setPlaceholder('¿Busca gente?…')
        .addOptions([
          { label: 'Sí', value: 'yes' },
          { label: 'No', value: 'no' },
        ]),
    ),
  ];

  return { embeds: [embed], components };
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
    const name = recruiting
      ? truncate(`🔒 Stack de ${leaderName} · ${room.mode} · ${room.maxSlots}p`, 100)
      : truncate(`🔒 Privado · ${leaderName}`, 100);
    await channel.setName(name);
    // Al reclutar, userLimit = cupos configurados; al cerrar, sin límite
    // (Connect de @everyone ya está denegado).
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