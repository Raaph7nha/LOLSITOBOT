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
    const lobby = this.get(interaction.channelId);
    if (!lobby) {
      await interaction.reply({ content: 'Este team ya no existe.', flags: MessageFlags.Ephemeral });
      return;
    }

    const { customId } = interaction;
    if (customId === 'team_close') return this.handleClose(interaction, lobby);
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

  private async handleClose(interaction: ButtonInteraction, lobby: TeamLobby): Promise<void> {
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

  /** Borra el canal de voz, desactiva el embed y elimina el lobby del registro. */
  async closeLobby(lobby: TeamLobby): Promise<void> {
    this.lobbies.delete(lobby.textChannelId);

    try {
      const guild = await this.client.guilds.fetch(lobby.guildId);
      const voice = guild.channels.cache.get(lobby.voiceChannelId);
      if (voice) await voice.delete().catch(() => undefined);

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

    // El registro del canal temporal ya no es necesario (se borra siempre,
    // aunque el canal sobreviviera por permisos).
    await this.database
      .deleteTempVoiceChannel(lobby.voiceChannelId)
      .catch(() => undefined);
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
    } catch (error) {
      logger.error('Falló el barrido de canales temporales', { error });
    } finally {
      this.sweeping = false;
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
