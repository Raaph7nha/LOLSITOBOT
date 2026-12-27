import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { buildLeaderboardEmbed } from '../embeds/leaderboardEmbed.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

export const data = new SlashCommandBuilder()
  .setName('leaderboard')
  .setDescription('Clasifica a los amigos vinculados por rango Solo/Dúo');

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply();
  const entradas = await context.leaderboards.getEntries();
  await interaction.editReply({ embeds: [buildLeaderboardEmbed(entradas)] });
}

export const command: SlashCommand = { data, execute };
