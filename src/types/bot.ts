import type {
  ChatInputCommandInteraction,
  Client,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
} from 'discord.js';
import type { AppServices } from '../services/index.js';

/** Un comando simple solo con opciones produce un builder "options only". */
export type CommandBuilder = SlashCommandBuilder | SlashCommandOptionsOnlyBuilder;

export interface BotContext extends AppServices {
  client: Client;
}

export interface SlashCommand {
  data: CommandBuilder;
  execute(interaction: ChatInputCommandInteraction, context: BotContext): Promise<void>;
}
