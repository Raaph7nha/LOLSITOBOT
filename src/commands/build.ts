import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { buildBuildEmbed } from '../embeds/buildEmbed.js';
import { ROLE_KEYS, ROLE_LABELS } from '../config/constants.js';
import type { LeagueRole } from '../types/app.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

export const data = new SlashCommandBuilder()
  .setName('build')
  .setDescription('Muestra runas, habilidades, hechizos y objetos recomendados')
  .addStringOption((option) =>
    option.setName('campeon').setDescription('Nombre del campeón').setRequired(true).setMaxLength(40),
  )
  .addStringOption((option) => {
    option.setName('linea').setDescription('Línea; se detecta automáticamente si se omite');
    for (const role of ROLE_KEYS) {
      option.addChoices({ name: ROLE_LABELS[role], value: role });
    }
    return option;
  });

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply();
  const champion = interaction.options.getString('campeon', true);
  const role = interaction.options.getString('linea') as LeagueRole | null;
  const view = await context.builds.getBuild(champion, role ?? undefined);
  await interaction.editReply({ embeds: [buildBuildEmbed(view)] });
}

export const command: SlashCommand = { data, execute };
