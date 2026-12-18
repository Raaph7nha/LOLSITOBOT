import type {
  ChatInputCommandInteraction,
  Client,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';
import type { AppServices } from '../services/index.js';
import type { TeamLobbyService } from '../services/teamLobbyService.js';

/**
 * Un comando simple solo con opciones produce un builder "options only" y uno
 * basado en subcomandos produce "subcommands only"; ambos son válidos.
 */
export type CommandBuilder =
  | SlashCommandBuilder
  | SlashCommandOptionsOnlyBuilder
  | SlashCommandSubcommandsOnlyBuilder;

export interface BotContext extends AppServices {
  client: Client;
  teamLobbies: TeamLobbyService;
}

export interface SlashCommand {
  data: CommandBuilder;
  execute(interaction: ChatInputCommandInteraction, context: BotContext): Promise<void>;
}
