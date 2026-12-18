import {
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import {
  BOT_CHANNEL_FEATURES,
  getBotChannelFeature,
  promptChannelSetup,
} from '../services/channelSetupService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

/**
 * `/config-canal` (solo admins): elige una función del bot y configura su canal
 * con los botones `✨ Crear canal nuevo con permisos` / `📌 Usar canal existente`
 * (helper reutilizable `promptChannelSetup`). El resultado se guarda en
 * `bot_channels` (Neon) y sobrevive a reinicios.
 */
export const data = new SlashCommandBuilder()
  .setName('config-canal')
  .setDescription('(Admin) Configura el canal de una función del bot (bot_channels)')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addStringOption((option) =>
    option
      .setName('canal')
      .setDescription('Función del bot cuyo canal quieres configurar')
      .setRequired(true)
      .addChoices(
        ...BOT_CHANNEL_FEATURES.map((feature) => ({
          name: `${feature.key} — ${feature.defaultName}`,
          value: feature.key,
        })),
      ),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  if (!interaction.guild) {
    await interaction.reply({
      content: 'Este comando solo puede usarse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({
      content: 'Este comando es exclusivo de administradores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const featureKey = interaction.options.getString('canal', true);
  const feature = getBotChannelFeature(featureKey);
  if (!feature) {
    await interaction.reply({
      content: '❌ Función no reconocida.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Configuración actual (si existe) como contexto del prompt.
  const current = await context.database.getBotChannel(featureKey);
  const currentNote = current
    ? `Canal actual: <#${current.channelId}>${current.readOnly ? ' (solo lectura)' : ''}.`
    : 'Sin canal configurado todavía.';
  const prompt = promptChannelSetup(
    interaction,
    feature.key,
    feature.defaultName,
    feature.isReadOnly,
    currentNote,
  );

  await interaction.reply({
    embeds: prompt.embeds,
    components: prompt.components,
    flags: MessageFlags.Ephemeral,
  });
}

export const command: SlashCommand = { data, execute };
