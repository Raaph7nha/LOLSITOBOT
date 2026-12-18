import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { buildActiveGameEmbed, buildIdleGameEmbed } from '../embeds/activeGameEmbed.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

export const data = new SlashCommandBuilder()
  .setName('partida-activa')
  .setDescription('Muestra jugadores, campeones y rangos de la partida en curso')
  .addUserOption((option) =>
    option.setName('usuario').setDescription('Amigo a consultar; por defecto, tú').setRequired(false),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply();
  const target = interaction.options.getUser('usuario') ?? interaction.user;
  const user = await context.accounts.requireLinkedUser(target.id);
  const view = await context.activeGames.getView(user);
  const embed = view
    ? await buildActiveGameEmbed(view, context.ddragon)
    : buildIdleGameEmbed(user);
  await interaction.editReply({ embeds: [embed] });
}

export const command: SlashCommand = { data, execute };
