import {
  ChannelType,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  VoiceChannel,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type Guild,
  type VoiceState,
} from 'discord.js';
import { COLORS, FIXED_LOL_CHANNEL_IDS, ROLE_KEYS, ROLE_LABELS } from '../config/constants.js';
import type { BotDatabase } from '../db/database.js';
import { buildTeamLobbyView } from '../embeds/teamLobbyEmbed.js';
import type { LeagueRole, TempVoiceChannel } from '../types/app.js';
import { logger } from '../utils/logger.js';

export const TEAM_QUEUES = ['Ranked Flex', 'Clash', 'Normales', 'ARAM'] as const;
export type TeamQueue = (typeof TEAM_QUEUES)[number];
export type TeamRole = LeagueRole;

/** Inactividad mínima antes de borrar un canal de voz temporal (30 s). */
const TEMP_VOICE_IDLE_MS = 30_000;
/** Cada cuánto se ejecuta el barrido de canales temporales inactivos. */
const TEMP_VOICE_SWEEP_MS = 30_000;
/** IDs fijos que NUNCA se borran (canales base del servidor LoL). */
const PROTECTED_CHANNEL_IDS = new Set<string>(Object.values(FIXED_LOL_CHANNEL_IDS));
/** Nombres de canales base que tampoco se tocan. */
const PROTECTED_CHANNEL_NAMES = /^(crear|general)$/i;

/** Prefijo de los canales de voz temporales que crea `/buscar-team`. */
const TEAM_CHANNEL_NAME_PREFIX = '🎮 Team de ';

/**
 * Errores tolerables al borrar canales de voz temporales: 10003 (Unknown
 * Channel/Guild — el canal ya no existe) y 50013 (Missing Permissions — sin
 * permisos). Ninguno debe romper el cierre manual ni el sweeper.
 */
function isTolerableChannelError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 10003 || code === 50013) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /Unknown (Channel|Guild)/i.test(message) || /Missing Permissions/i.test(message);
}

/** Categoría fija donde /buscar-team crea los canales de voz (siempre públicos). */
const TEAM_VOICE_CATEGORY_ID = process.env.TEAM_VOICE_CATEGORY_ID ?? '1557879624677990411';

export interface TeamLobby {
  guildId: string;
  textChannelId: string;
  voiceChannelId: string;
  creatorId: string;
  creatorName: string;
  queue: TeamQueue;
  embedMessageId: string | null;
  roles: Record<TeamRole, string | null>;
  notifiedMatchId: string | null;
}

function emptyRoles(): Record<TeamRole, string | null> {
  return { top: null, jungle: null, mid: null, adc: null, support: null };
}

/**
 * Gestiona los lobbies de `/buscar-team`: estado de los cupos por rol, botones
 * (asignar/salir/cerrar), movimiento a voz y limpieza del canal temporal.
 *
 * Los canales temporales se registran en Neon (`temp_voice_channels`) y un
 * sweeper cada 30 s los borra si siguen vacíos, incluso si nunca entró nadie
 * o si Render se reinició (el estado de inactividad sobrevive en la BD).
 */
export class TeamLobbyService {
  private readonly lobbies = new Map<string, TeamLobby>();
  private sweeperTimer: NodeJS.Timeout | null = null;
  private sweeping = false;
  /**
   * Canal de voz huérfano (sin fila útil en `temp_voice_channels`) → momento
   * en que el sweeper lo vio vacío por primera vez. Se descarta cuando el
   * canal vuelve a ocuparse o deja de existir.
   */
  private readonly orphanEmptySince = new Map<string, number>();

  constructor(
    private readonly client: Client,
    private readonly database: BotDatabase,
  ) {}

  list(): TeamLobby[] {
    return [...this.lobbies.values()];
  }

  get(textChannelId: string): TeamLobby | null {
    return this.lobbies.get(textChannelId) ?? null;
  }

  getByVoiceChannel(voiceChannelId: string): TeamLobby | null {
    for (const lobby of this.lobbies.values()) {
      if (lobby.voiceChannelId === voiceChannelId) return lobby;
    }
    return null;
  }

  findRoleOf(lobby: TeamLobby, userId: string): TeamRole | null {
    for (const role of ROLE_KEYS) {
      if (lobby.roles[role] === userId) return role;
    }
    return null;
  }

  /** Crea el canal de voz temporal, publica el embed interactivo y registra el lobby. */
  async createLobby(
    interaction: ChatInputCommandInteraction,
    queue: TeamQueue,
    creatorRole: TeamRole | null,
  ): Promise<TeamLobby> {
    const guild = interaction.guild;
    const member = interaction.member;
    if (!guild || !(member instanceof GuildMember)) {
      throw new Error('crear team requiere ejecutarse en un servidor con miembros en caché');
    }

    // Valida la categoría fija; si no existe o no es una categoría, cae a null sin romper.
    const category =
      guild.channels.cache.get(TEAM_VOICE_CATEGORY_ID) ??
      (await guild.channels.fetch(TEAM_VOICE_CATEGORY_ID).catch(() => null));
    const parentId =
      category && category.type === ChannelType.GuildCategory ? category.id : null;

    const voice = await guild.channels.create({
      name: `🎮 Team de ${member.displayName}`,
      type: ChannelType.GuildVoice,
      parent: parentId,
      // Público: @everyone puede ver y conectarse (sin deny); el resto hereda de la categoría.
      permissionOverwrites: [
        {
          id: guild.roles.everyone.id,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
        },
      ],
    });

    // Registro persistente en Neon con `empty_since = NOW()`: si nadie entra,
    // el sweeper de 30 s lo borrará; si Render se reinicia, el estado sigue ahí.
    await this.database
      .registerTempVoiceChannel({
        channelId: voice.id,
        guildId: guild.id,
        parentId,
        ownerId: member.id,
      })
      .catch((error: unknown) =>
        logger.warn('No se pudo registrar el canal de voz temporal', {
          channelId: voice.id,
          error,
        }),
      );

    // Si el creador ya está en voz, lo movemos al canal temporal.
    if (member.voice?.channel) {
      await member.voice.setChannel(voice).catch(() => undefined);
    }

    const roles = emptyRoles();
    if (creatorRole) roles[creatorRole] = member.id;

    const lobby: TeamLobby = {
      guildId: guild.id,
      textChannelId: interaction.channelId,
      voiceChannelId: voice.id,
      creatorId: member.id,
      creatorName: member.displayName,
      queue,
      embedMessageId: null,
      roles,
      notifiedMatchId: null,
    };

    const view = buildTeamLobbyView(lobby);
    const textChannel = await guild.channels.fetch(interaction.channelId);
    if (textChannel && 'send' in textChannel && typeof textChannel.send === 'function') {
      const message = await textChannel.send({ embeds: view.embeds, components: view.components });
      lobby.embedMessageId = message.id;
    }

    this.lobbies.set(lobby.textChannelId, lobby);
    logger.info('Team lobby creado', {
      textChannelId: lobby.textChannelId,
      voiceChannelId: lobby.voiceChannelId,
      creatorId: lobby.creatorId,
      queue,
    });
    return lobby;
  }

  /** Enruta los botones del team (roles, salir, cerrar). */
  async handleButton(interaction: ButtonInteraction): Promise<void> {
    const { customId } = interaction;

    // «Cerrar sala»: el customId nuevo trae el channelId del canal de voz
    // (`team_close:<voiceChannelId>`), lo que permite cerrar la sala aunque el
    // registro del team ya no exista (p. ej. tras un reinicio de Render). El
    // formato legacy `team_close` (embeds antiguos, sin channelId) requiere el
    // lobby en memoria.
    if (customId === 'team_close' || customId.startsWith('team_close:')) {
      const voiceChannelId = customId.startsWith('team_close:')
        ? customId.slice('team_close:'.length)
        : null;
      await this.handleClose(interaction, voiceChannelId);
      return;
    }

    const lobby = this.get(interaction.channelId);
    if (!lobby) {
      await interaction.reply({ content: 'Este team ya no existe.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (customId === 'team_leave') return this.handleLeave(interaction, lobby);

    const role = customId.startsWith('team_') ? (customId.slice('team_'.length) as TeamRole) : null;
    if (!role || !ROLE_KEYS.includes(role)) {
      await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
      return;
    }
    await this.handleRoleJoin(interaction, lobby, role);
  }

  private async handleRoleJoin(
    interaction: ButtonInteraction,
    lobby: TeamLobby,
    role: TeamRole,
  ): Promise<void> {
    const userId = interaction.user.id;
    const current = lobby.roles[role];
    if (current && current !== userId) {
      await interaction.reply({
        content: `El rol **${ROLE_LABELS[role]}** ya está ocupado.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // Libera el rol anterior del usuario (si cambiaba de rol) y asigna el nuevo.
    const oldRole = this.findRoleOf(lobby, userId);
    if (oldRole) lobby.roles[oldRole] = null;
    lobby.roles[role] = userId;
    await this.refreshEmbed(lobby);

    const lines = [`✅ Rol **${ROLE_LABELS[role]}** asignado.`];
    const member = interaction.member;
    if (member instanceof GuildMember && member.voice?.channel) {
      const voice = interaction.guild?.channels.cache.get(lobby.voiceChannelId);
      if (voice instanceof VoiceChannel) {
        await member.voice.setChannel(voice).catch(() => undefined);
      }
    } else {
      lines.push(`🔊 Conéctate al canal de voz: <#${lobby.voiceChannelId}>`);
    }
    await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
  }

  private async handleLeave(interaction: ButtonInteraction, lobby: TeamLobby): Promise<void> {
    const oldRole = this.findRoleOf(lobby, interaction.user.id);
    if (!oldRole) {
      await interaction.reply({
        content: 'No estás en ningún rol de este team.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    lobby.roles[oldRole] = null;
    await this.refreshEmbed(lobby);
    await interaction.reply({
      content: `👋 Saliste del team. El rol **${ROLE_LABELS[oldRole]}** quedó libre.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async handleClose(
    interaction: ButtonInteraction,
    voiceChannelId: string | null,
  ): Promise<void> {
    const lobby = this.get(interaction.channelId);

    // Sin registro de team (p. ej. tras un reinicio de Render): si el botón
    // traía un channelId válido de sala temporal, se cierra igual y se
    // confirma, en vez de fallar con «Este team ya no existe.» y dejar el
    // canal huérfano.
    if (!lobby) {
      if (!voiceChannelId) {
        await interaction.reply({
          content: 'Este team ya no existe.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await this.closeOrphanTeamChannel(interaction, voiceChannelId);
      return;
    }

    const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
    const isCreator = lobby.creatorId === interaction.user.id;
    if (!isAdmin && !isCreator) {
      await interaction.reply({
        content: 'Solo el creador o un administrador pueden cerrar la sala.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await this.closeLobby(lobby);
    await interaction.reply({ content: '🔒 Sala cerrada.', flags: MessageFlags.Ephemeral });
  }

  /**
   * Cierra una sala temporal huérfana (el registro del team ya no existe):
   * valida que el channelId traído sea una sala `🎮 Team de ` (nunca
   * CREAR/GENERAL, IDs fijos ni canales ajenos), borra su fila en
   * `temp_voice_channels` y elimina el canal. Tolera 10003/50013.
   */
  private async closeOrphanTeamChannel(
    interaction: ButtonInteraction,
    voiceChannelId: string,
  ): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({
        content: 'Esto solo puede usarse dentro de un servidor.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const channel =
      guild.channels.cache.get(voiceChannelId) ??
      (await guild.channels.fetch(voiceChannelId).catch(() => null));

    // El canal ya no existe (10003): se confirma el cierre y se limpia el registro.
    if (!channel) {
      await this.database.deleteTempVoiceChannel(voiceChannelId).catch(() => undefined);
      await interaction.reply({ content: '🔒 Sala cerrada.', flags: MessageFlags.Ephemeral });
      return;
    }

    // Salvaguardas: nunca CREAR/GENERAL, IDs fijos, ni canales que no sean
    // salas temporales de team (evita borrar un canal cualquiera).
    if (
      PROTECTED_CHANNEL_IDS.has(channel.id) ||
      PROTECTED_CHANNEL_NAMES.test(channel.name) ||
      !(channel instanceof VoiceChannel) ||
      !channel.name.startsWith(TEAM_CHANNEL_NAME_PREFIX)
    ) {
      await interaction.reply({
        content: '⚠️ El canal asociado ya no es una sala temporal de team válida.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // La fila en temp_voice_channels ya no es necesaria.
    await this.database.deleteTempVoiceChannel(channel.id).catch(() => undefined);

    try {
      await channel.delete('LOLSITO: sala de team cerrada (canal huérfano)');
      await interaction.reply({ content: '🔒 Sala cerrada.', flags: MessageFlags.Ephemeral });
      logger.info('Sala temporal huérfana cerrada desde el botón', {
        channelId: channel.id,
        userId: interaction.user.id,
      });
    } catch (error) {
      if (isTolerableChannelError(error)) {
        await interaction.reply({ content: '🔒 Sala cerrada.', flags: MessageFlags.Ephemeral });
        logger.warn('Canal huérfano ya no existe o sin permisos para borrarlo', {
          channelId: channel.id,
          error,
        });
        return;
      }
      logger.warn('No se pudo borrar el canal huérfano al cerrar la sala', {
        channelId: channel.id,
        error,
      });
      await interaction.reply({
        content: '⚠️ No pude cerrar la sala ahora mismo. Inténtalo de nuevo en unos segundos.',
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  /**
   * Cierra un team en orden seguro: primero intenta eliminar el canal de voz
   * asociado (nunca CREAR/GENERAL; tolera 10003/50013) y luego limpia los
   * registros (lobby en memoria + fila en `temp_voice_channels`), de modo que
   * ni el canal ni el registro queden huérfanos.
   */
  async closeLobby(lobby: TeamLobby): Promise<void> {
    try {
      const guild = await this.client.guilds.fetch(lobby.guildId);

      // 1) Primero el canal de voz (caché → fetch; nunca CREAR/GENERAL/fijos).
      await this.deleteLobbyVoiceChannel(guild, lobby.voiceChannelId);

      // 2) Desactiva el embed interactivo del lobby en el canal de texto.
      if (lobby.embedMessageId) {
        const channel = await guild.channels.fetch(lobby.textChannelId);
        if (channel && channel.isTextBased()) {
          const message = await channel.messages.fetch(lobby.embedMessageId).catch(() => null);
          if (message) {
            const closed = new EmbedBuilder()
              .setColor(COLORS.neutral)
              .setTitle('🔒 Sala cerrada')
              .setDescription('El team se ha cerrado. Crea otro con `/buscar-team`.')
              .setTimestamp(new Date());
            await message.edit({ embeds: [closed], components: [] }).catch(() => undefined);
          }
        }
      }
      logger.info('Team lobby cerrado', { textChannelId: lobby.textChannelId });
    } catch (error) {
      logger.warn('No se pudo cerrar el lobby del team', { error });
    }

    // 3) Limpieza de registros: lobby en memoria + fila en temp_voice_channels
    //    (se borra siempre, aunque el canal sobreviviera por permisos).
    this.lobbies.delete(lobby.textChannelId);
    await this.database
      .deleteTempVoiceChannel(lobby.voiceChannelId)
      .catch(() => undefined);
  }

  /**
   * Elimina el canal de voz de un lobby: caché primero y fetch como respaldo
   * (un canal fuera de caché ya no deja la sala huérfana). Nunca toca IDs
   * fijos ni CREAR/GENERAL; tolera 10003 (Unknown Channel) y 50013 (Missing
   * Permissions) sin lanzar.
   */
  private async deleteLobbyVoiceChannel(guild: Guild, voiceChannelId: string): Promise<void> {
    if (PROTECTED_CHANNEL_IDS.has(voiceChannelId)) return;

    const channel =
      guild.channels.cache.get(voiceChannelId) ??
      (await guild.channels.fetch(voiceChannelId).catch(() => null));
    if (!channel) return; // 10003: el canal ya no existe
    if (PROTECTED_CHANNEL_NAMES.test(channel.name)) return; // nunca CREAR/GENERAL
    if (!(channel instanceof VoiceChannel)) return;

    try {
      await channel.delete('LOLSITO: team cerrado');
    } catch (error) {
      if (isTolerableChannelError(error)) {
        logger.warn('Canal de voz del team ya no existe o sin permisos (10003/50013 tolerado)', {
          voiceChannelId,
          error,
        });
        return;
      }
      logger.warn('No se pudo borrar el canal de voz del team', { voiceChannelId, error });
    }
  }

  /**
   * Reacciona a cambios de voz de los canales de los lobbies: si el canal
   * temporal queda con 0 miembros empieza a contar inactividad (`empty_since`);
   * si entra alguien, el contador se reinicia. La eliminación la hace el
   * sweeper cada 30 s (persistente en Neon, sobrevive a reinicios).
   */
  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const channel = newState.channel ?? oldState.channel;
    if (!channel) return;
    const lobby = this.getByVoiceChannel(channel.id);
    if (!lobby) return; // solo se gestionan los canales temporales de lobbies

    try {
      if (channel.members.size === 0) {
        await this.database.markTempVoiceChannelEmpty(channel.id);
      } else {
        await this.database.clearTempVoiceChannelEmptySince(channel.id);
      }
    } catch (error) {
      logger.warn('No se pudo actualizar empty_since del canal temporal', {
        channelId: channel.id,
        error,
      });
    }
  }

  // ── Sweeper de canales temporales inactivos ──────────────────────────────

  /** Inicia el barrido: una pasada inmediata al iniciar + cada 30 s. */
  startSweeper(): void {
    if (this.sweeperTimer) return;
    void this.sweepIdleChannels();
    this.sweeperTimer = setInterval(() => void this.sweepIdleChannels(), TEMP_VOICE_SWEEP_MS);
    this.sweeperTimer.unref?.();
    logger.info('Sweeper de canales de voz temporales iniciado', {
      intervalMs: TEMP_VOICE_SWEEP_MS,
      idleMs: TEMP_VOICE_IDLE_MS,
    });
  }

  stopSweeper(): void {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
  }

  async sweepIdleChannels(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      // Pasada 1: filas registradas en temp_voice_channels (empty_since persistente).
      const rows = await this.database.listIdleTempVoiceChannels(TEMP_VOICE_IDLE_MS);
      for (const row of rows) {
        try {
          await this.sweepChannel(row);
        } catch (error) {
          logger.warn('Falló el barrido de un canal temporal; se reintentará', {
            channelId: row.channelId,
            error,
          });
        }
      }
      // Pasada 2: salas huérfanas (sin fila útil) con nombre `🎮 Team de `.
      await this.sweepOrphanTeamChannels();
    } catch (error) {
      logger.error('Falló el barrido de canales temporales', { error });
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Barrido de huérfanos: canales de voz dentro de la categoría fija cuyo
   * nombre empieza por `🎮 Team de ` (nunca CREAR/GENERAL ni IDs fijos) y que
   * llevan >= 30 s con `members.size === 0`. Cubre salas sin fila en
   * `temp_voice_channels` (registro perdido tras un fallo o reinicio). El
   * contador de vacío vive en memoria: el primer avistamiento vacío lo
   * registra y el siguiente barrido (>= 30 s después) lo elimina si sigue
   * vacío; si alguien vuelve a entrar, se descarta.
   */
  async sweepOrphanTeamChannels(): Promise<void> {
    const nowMs = Date.now();
    const seenEmpty = new Set<string>();

    for (const guild of this.client.guilds.cache.values()) {
      for (const channel of guild.channels.cache.values()) {
        if (!(channel instanceof VoiceChannel)) continue;
        if (channel.parentId !== TEAM_VOICE_CATEGORY_ID) continue;
        if (PROTECTED_CHANNEL_IDS.has(channel.id)) continue;
        if (PROTECTED_CHANNEL_NAMES.test(channel.name)) continue; // nunca CREAR/GENERAL
        if (!channel.name.startsWith(TEAM_CHANNEL_NAME_PREFIX)) continue;

        if (channel.members.size > 0) {
          this.orphanEmptySince.delete(channel.id); // volvió a ocuparse
          continue;
        }

        seenEmpty.add(channel.id);
        const firstEmptyMs = this.orphanEmptySince.get(channel.id);
        if (firstEmptyMs === undefined) {
          this.orphanEmptySince.set(channel.id, nowMs); // primer avistamiento vacío
          continue;
        }
        if (nowMs - firstEmptyMs < TEMP_VOICE_IDLE_MS) continue; // aún no cumple 30 s

        this.orphanEmptySince.delete(channel.id);

        // Si aún hay un lobby en memoria apuntando al canal, se cierra de
        // forma formal (embed + registros); si no, es un huérfano puro.
        const lobby = this.getByVoiceChannel(channel.id);
        if (lobby) {
          await this.closeLobby(lobby);
          continue;
        }

        try {
          await channel.delete('LOLSITO: sala temporal huérfana vacía 30 s');
          logger.info('Canal de voz huérfano de team eliminado', { channelId: channel.id });
        } catch (error) {
          if (!isTolerableChannelError(error)) {
            logger.warn('No se pudo borrar la sala huérfana; se reintentará', {
              channelId: channel.id,
              error,
            });
            continue; // conserva el contador para el próximo barrido
          }
          logger.warn('Sala huérfana ya no existe o sin permisos; se limpia el registro', {
            channelId: channel.id,
            error,
          });
        }

        // Limpia la fila en temp_voice_channels (si el canal estaba registrado).
        await this.database.deleteTempVoiceChannel(channel.id).catch(() => undefined);
      }
    }

    // Descarta contadores de canales que dejaron de verse vacíos (ocupados o borrados).
    for (const channelId of [...this.orphanEmptySince.keys()]) {
      if (!seenEmpty.has(channelId)) this.orphanEmptySince.delete(channelId);
    }
  }

  private async sweepChannel(row: TempVoiceChannel): Promise<void> {
    // Defensa en profundidad: nunca tocar canales base ni IDs fijos.
    if (PROTECTED_CHANNEL_IDS.has(row.channelId)) {
      await this.database.deleteTempVoiceChannel(row.channelId).catch(() => undefined);
      return;
    }

    const guild =
      this.client.guilds.cache.get(row.guildId) ??
      (await this.client.guilds.fetch(row.guildId).catch(() => null));
    if (!guild) {
      await this.database.deleteTempVoiceChannel(row.channelId).catch(() => undefined);
      return;
    }

    const channel =
      guild.channels.cache.get(row.channelId) ??
      (await guild.channels.fetch(row.channelId).catch(() => null));

    // Unknown Channel: el canal ya no existe → solo se limpia el registro.
    if (!channel) {
      await this.database.deleteTempVoiceChannel(row.channelId).catch(() => undefined);
      return;
    }
    if (!(channel instanceof VoiceChannel) || PROTECTED_CHANNEL_NAMES.test(channel.name)) {
      await this.database.deleteTempVoiceChannel(row.channelId).catch(() => undefined);
      return;
    }

    // Verificación en Discord: si entró alguien mientras tanto, se reinicia el
    // contador y el canal queda intacto.
    if (channel.members.size > 0) {
      await this.database
        .clearTempVoiceChannelEmptySince(row.channelId)
        .catch(() => undefined);
      return;
    }

    // Vacío ≥ 30 s → borrar el canal y cerrar el lobby asociado (si existe).
    const lobby = this.getByVoiceChannel(row.channelId);
    if (lobby) {
      await this.closeLobby(lobby);
    } else {
      try {
        await channel.delete('LOLSITO: canal de voz temporal inactivo 30 s');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const tolerable =
          /Unknown (Channel|Guild)/i.test(message) || /Missing Permissions/i.test(message);
        if (!tolerable) {
          logger.warn('No se pudo borrar el canal temporal inactivo; se reintentará', {
            channelId: row.channelId,
            error,
          });
          return; // se conserva la fila para el próximo barrido
        }
        logger.warn('Canal temporal inactivo ya no existe o sin permisos para borrarlo', {
          channelId: row.channelId,
          error,
        });
      }
    }

    await this.database.deleteTempVoiceChannel(row.channelId).catch(() => undefined);
    logger.info('Canal de voz temporal inactivo eliminado', {
      channelId: row.channelId,
      ownerId: row.ownerId,
    });
  }

  /** Vuelve a pintar el embed interactivo tras un cambio de estado. */
  private async refreshEmbed(lobby: TeamLobby): Promise<void> {
    if (!lobby.embedMessageId) return;
    try {
      const guild = await this.client.guilds.fetch(lobby.guildId);
      const channel = await guild.channels.fetch(lobby.textChannelId);
      if (channel && channel.isTextBased()) {
        const message = await channel.messages.fetch(lobby.embedMessageId);
        const view = buildTeamLobbyView(lobby);
        await message.edit({ embeds: view.embeds, components: view.components });
      }
    } catch (error) {
      logger.warn('No se pudo actualizar el embed del team', { error });
    }
  }
}
