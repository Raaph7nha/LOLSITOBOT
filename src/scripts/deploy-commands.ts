import { loadConfig } from '../config/env.js';
import { logger, setLogLevel } from '../utils/logger.js';
import { registerGuildCommands } from './registerGuildCommands.js';

async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  const count = await registerGuildCommands(config);
  logger.info(`Se registraron ${count} comandos correctamente`);
}

main().catch((error: unknown) => {
  logger.error('No se pudieron registrar los comandos', { error });
  process.exitCode = 1;
});
