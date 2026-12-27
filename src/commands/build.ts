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
    for (const rol of ROLE_KEYS) {
      option.addChoices({ name: ROLE_LABELS[rol], value: rol });
    }
    return option;
  });

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply();
  const campeon = interaction.options.getString('campeon', true);
  const rol = interaction.options.getString('linea') as LeagueRole | null;
  const vista = await context.builds.getBuild(campeon, rol ?? undefined);
  await interaction.editReply({ embeds: [buildBuildEmbed(vista)] });
}

export const command: SlashCommand = { data, execute };
