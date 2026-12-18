import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { ROLE_KEYS } from '../config/constants.js';
import {
  TEAM_QUEUES,
  type TeamQueue,
  type TeamRole,
} from '../services/teamLobbyService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

const ROLE_CHOICE_LABELS: Record<TeamRole, string> = {
  top: 'Top',
  jungle: 'Jungla',
  mid: 'Mid',
  adc: 'ADC',
  support: 'Support',
};

export const data = new SlashCommandBuilder()
  .setName('buscar-team')
  .setDescription('Crea un team con cupos por rol y scouting automático al entrar a partida')
  .addStringOption((option) => {
    option.setName('cola').setDescription('Modalidad a la que jugarán').setRequired(false);
    for (const queue of TEAM_QUEUES) {
      option.addChoices({ name: queue, value: queue });
    }
    return option;
  })
  .addStringOption((option) => {
    option
      .setName('rol_creador')
      .setDescription('Rol que ocuparás al crear el team')
      .setRequired(false);
    for (const role of ROLE_KEYS) {
      option.addChoices({ name: ROLE_CHOICE_LABELS[role], value: role });
    }
    return option;
  });

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const existing = context.teamLobbies.get(interaction.channelId);
  if (existing) {
    await interaction.editReply({
      content:
        'Ya hay un team activo en este canal. Usa ese o ciérralo con el botón «Cerrar sala».',
    });
    return;
  }

  const queue = (interaction.options.getString('cola') ?? 'Ranked Flex') as TeamQueue;
  const creatorRole = interaction.options.getString('rol_creador') as TeamRole | null;

  const lobby = await context.teamLobbies.createLobby(interaction, queue, creatorRole);
  await interaction.editReply({
    content: `✅ Team creado. Canal de voz: <#${lobby.voiceChannelId}>. Elige tu rol en el mensaje publicado.`,
  });
}

export const command: SlashCommand = { data, execute };
