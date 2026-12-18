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
import { COLORS, ROLE_KEYS, ROLE_LABELS } from '../config/constants.js';
import { buildTeamLobbyView } from '../embeds/teamLobbyEmbed.js';
import type { LeagueRole } from '../types/app.js';
import { logger } from '../utils/logger.js';

export const TEAM_QUEUES = ['Ranked Flex', 'Clash', 'Normales', 'ARAM'] as const;
export type TeamQueue = (typeof TEAM_QUEUES)[number];
export type TeamRole = LeagueRole;

/** Milisegundos de gracia antes de borrar el canal de voz con 0 humanos. */
const VOICE_GRACE_MS = 30_000;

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
  cleanupTimer: NodeJS.Timeout | null;
}

function emptyRoles(): Record<TeamRole, string | null> {
  return { top: null, jungle: null, mid: null, adc: null, support: null };
}

/**
 * Gestiona los lobbies de `/buscar-team`: estado de los cupos por rol, botones
 * (asignar/salir/cerrar), movimiento a voz y limpieza del canal temporal.
 */
export class TeamLobbyService {
  private readonly lobbies = new Map<string, TeamLobby>();

  constructor(private readonly client: Client) {}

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
      cleanupTimer: null,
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
    if (lobby.cleanupTimer) {
      clearTimeout(lobby.cleanupTimer);
      lobby.cleanupTimer = null;
    }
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
  }

  /** Reacciona a cambios de voz: programa o cancela la limpieza tras 30 s de gracia. */
  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const channel = newState.channel ?? oldState.channel;
    if (!channel) return;
    const lobby = this.getByVoiceChannel(channel.id);
    if (!lobby) return;

    const humans = [...channel.members.values()].filter((m) => !m.user.bot);
    if (humans.length === 0) {
      if (!lobby.cleanupTimer) {
        lobby.cleanupTimer = setTimeout(() => {
          lobby.cleanupTimer = null;
          void this.cleanupIfEmpty(lobby);
        }, VOICE_GRACE_MS);
      }
    } else if (lobby.cleanupTimer) {
      clearTimeout(lobby.cleanupTimer);
      lobby.cleanupTimer = null;
    }
  }

  private async cleanupIfEmpty(lobby: TeamLobby): Promise<void> {
    try {
      const guild = await this.client.guilds.fetch(lobby.guildId);
      const channel =
        guild.channels.cache.get(lobby.voiceChannelId) ??
        (await guild.channels.fetch(lobby.voiceChannelId).catch(() => null));
      if (channel instanceof VoiceChannel) {
        const humans = [...channel.members.values()].filter((m) => !m.user.bot);
        if (humans.length > 0) return; // volvió a entrar gente
      }
      await this.closeLobby(lobby);
    } catch (error) {
      logger.warn('No se pudo verificar el canal de voz del team', { error });
    }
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
