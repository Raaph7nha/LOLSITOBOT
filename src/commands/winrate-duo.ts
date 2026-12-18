import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { buildDuoEmbed } from '../embeds/duoEmbed.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { DifferentUsersRequiredError } from '../utils/errors.js';

export const data = new SlashCommandBuilder()
  .setName('winrate-duo')
  .setDescription('Analiza las partidas recientes de dos amigos en el mismo equipo')
  .addUserOption((option) =>
    option.setName('amigo1').setDescription('Primer jugador').setRequired(true),
  )
  .addUserOption((option) =>
    option.setName('amigo2').setDescription('Segundo jugador').setRequired(true),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply();
  const firstDiscordUser = interaction.options.getUser('amigo1', true);
  const secondDiscordUser = interaction.options.getUser('amigo2', true);
  if (firstDiscordUser.id === secondDiscordUser.id) throw new DifferentUsersRequiredError();

  const first = await context.accounts.requireLinkedUser(firstDiscordUser.id);
  const second = await context.accounts.requireLinkedUser(secondDiscordUser.id);
  const result = await context.duos.getStats(first, second);
  await interaction.editReply({ embeds: [buildDuoEmbed(result)] });
}

export const command: SlashCommand = { data, execute };
