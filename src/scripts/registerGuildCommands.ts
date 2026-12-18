import { REST, Routes } from 'discord.js';
import { commands } from '../commands/index.js';
import type { AppConfig } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Registra (o actualiza) los Slash Commands del bot en el guild configurado.
 * Lo usan tanto el script manual `npm run deploy-commands` como el arranque del
 * bot (Events.ClientReady), de modo que los comandos quedan siempre sincronizados
 * con el código sin necesidad de ejecutar nada a mano.
 */
export async function registerGuildCommands(config: AppConfig): Promise<number> {
  const rest = new REST({ version: '10' }).setToken(config.discordToken);
  const body = commands.map((command) => command.data.toJSON());

  await rest.put(
    Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId),
    { body },
  );

  logger.info('Slash Commands registrados en el guild', {
    guildId: config.discordGuildId,
    commands: commands.map((command) => command.data.name),
  });
  return body.length;
}
