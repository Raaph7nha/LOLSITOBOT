import type {
  ChatInputCommandInteraction,
  Client,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';
import type { AppServices } from '../services/index.js';
import type { TeamLobbyService } from '../services/teamLobbyService.js';
import type { LolNewsWorker } from '../workers/lolNewsWorker.js';
import type { TeamMatchWorker } from '../workers/teamMatchWorker.js';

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
  /**
   * Worker de scouting; se asigna al arrancar (index.ts). Su snapshot de
   * partidas activas (`getActiveGameStacks`) lo consume `/stacks` sin llamadas
   * extra a Riot.
   */
  teamWorker?: TeamMatchWorker;
  /**
   * Worker de anuncios de noticias de LoL; se asigna al arrancar (index.ts).
   * Su `tick()` lo invoca el botón «Forzar revisión» del panel `/admin`.
   */
  lolNewsWorker?: LolNewsWorker;
}

export interface SlashCommand {
  data: CommandBuilder;
  execute(interaction: ChatInputCommandInteraction, context: BotContext): Promise<void>;
}
