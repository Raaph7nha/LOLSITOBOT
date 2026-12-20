import { REST, Routes } from 'discord.js';
import { commands } from '../commands/index.js';
import type { AppConfig } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Registra (o actualiza) los Slash Commands del bot en el guild configurado.
 * Lo usan tanto el script manual `npm run deploy-commands` como el arranque del
 * bot (Events.ClientReady), de modo que los comandos quedan siempre sincronizados
 * con el código sin necesidad de ejecutar nada a mano.
 *
 * El PUT es guild-scoped (`DISCORD_GUILD_ID`): la actualización es inmediata en
 * ese guild. Se confirma contra la RESPUESTA de Discord (no contra lo enviado)
 * y se reintenta hasta 3 veces ante fallos transitorios (p. ej. 429), porque un
 * PUT fallido dejaría los comandos desactualizados hasta el siguiente reinicio.
 */

/** Intentos del PUT de comandos (el REST de discord.js ya reintenta 429 solo). */
const REGISTER_ATTEMPTS = 3;

/** Pausa creciente entre intentos (ms). */
const REGISTER_RETRY_DELAYS_MS = [5_000, 15_000] as const;

export async function registerGuildCommands(config: AppConfig): Promise<number> {
  const rest = new REST({ version: '10' }).setToken(config.discordToken);
  const body = commands.map((command) => command.data.toJSON());
  const route = Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId);
  const sentNames = body.map((command) => command.name);

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= REGISTER_ATTEMPTS; attempt += 1) {
    try {
      const registered = (await rest.put(route, { body })) as Array<{ name?: string }>;
      const registeredNames = registered
        .map((command) => command.name)
        .filter((name): name is string => Boolean(name));

      logger.info('Slash Commands registrados en el guild (confirmado por Discord)', {
        guildId: config.discordGuildId,
        sent: sentNames,
        registered: registeredNames,
      });

      const missing = sentNames.filter((name) => !registeredNames.includes(name));
      if (missing.length > 0) {
        logger.warn('Discord no confirmó el registro de algunos comandos', { missing });
      }
      return body.length;
    } catch (error) {
      lastError = error;
      logger.warn(`Fallo registrando Slash Commands (intento ${attempt}/${REGISTER_ATTEMPTS})`, {
        error,
      });
      if (attempt < REGISTER_ATTEMPTS) {
        await new Promise((resolve) =>
          setTimeout(resolve, REGISTER_RETRY_DELAYS_MS[attempt - 1] ?? 5_000),
        );
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('No se pudieron registrar los Slash Commands tras varios intentos.');
}
