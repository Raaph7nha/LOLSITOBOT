import {
  MessageFlags,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { logger } from './logger.js';
import { toUserMessage } from './errors.js';

/** Enlace permanente a un mensaje publicado en un canal del guild. */
export function messageLink(guildId: string, channelId: string, messageId: string): string {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

export async function replyWithError(
  interaction: ChatInputCommandInteraction,
  error: unknown,
): Promise<void> {
  logger.error('Falló un comando de Discord', {
    command: interaction.commandName,
    userId: interaction.user.id,
    error,
  });
  const content = `❌ ${toUserMessage(error)}`;
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content, embeds: [] });
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  } catch (replyError) {
    logger.error('No se pudo responder con el error del comando', {
      command: interaction.commandName,
      error: replyError,
    });
  }
}
