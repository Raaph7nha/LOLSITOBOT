import { REST, Routes } from 'discord.js';
import { commands } from '../commands/index.js';
import { loadConfig } from '../config/env.js';
import { logger, setLogLevel } from '../utils/logger.js';

async function deployCommands(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  const rest = new REST({ version: '10' }).setToken(config.discordToken);
  const body = commands.map((command) => command.data.toJSON());

  logger.info('Registrando Slash Commands en el servidor', {
    guildId: config.discordGuildId,
    commands: commands.map((command) => command.data.name),
  });
  await rest.put(
    Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId),
    { body },
  );
  logger.info(`Se registraron ${body.length} comandos correctamente`);
}

deployCommands().catch((error: unknown) => {
  logger.error('No se pudieron registrar los comandos', { error });
  process.exitCode = 1;
});
