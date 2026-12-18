import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { buildProfileEmbed } from '../embeds/profileEmbed.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

export const data = new SlashCommandBuilder()
  .setName('perfil')
  .setDescription('Muestra rango, maestrías y estado en vivo de un invocador vinculado')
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
  const profile = await context.profiles.getProfile(user);
  const embed = await buildProfileEmbed(profile, context.ddragon);
  await interaction.editReply({ embeds: [embed] });
}

export const command: SlashCommand = { data, execute };
