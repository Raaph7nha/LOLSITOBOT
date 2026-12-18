import { createServer, type Server } from 'node:http';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { commandCollection } from './commands/index.js';
import { loadConfig } from './config/env.js';
import { buildWelcomeEmbed } from './embeds/welcomeEmbed.js';
import { createAppServices } from './services/index.js';
import { registerGuildCommands } from './scripts/registerGuildCommands.js';
import type { BotContext } from './types/bot.js';
import { replyWithError } from './utils/discord.js';
import { logger, setLogLevel } from './utils/logger.js';
import { MatchWorker } from './workers/matchWorker.js';

/**
 * Servidor HTTP ligero de healthcheck/keep-alive para Render.
 * Responde 200 OK con {"status":"ok"} en GET / y GET /health.
 */
function startHealthServer(): Server {
  const port = Number(process.env.PORT || 3000);
  const server = createServer((req, res) => {
    const isHealth = req.method === 'GET' && (req.url === '/' || req.url === '/health');
    if (isHealth) {
      const body = JSON.stringify({ status: 'ok' });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'not_found' }));
  });

  server.listen(port, '0.0.0.0', () => {
    logger.info('Servidor de healthcheck escuchando', { port, host: '0.0.0.0' });
  });
  server.on('error', (error) => {
    logger.error('Error en el servidor de healthcheck', { error });
  });
  return server;
}

async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  // El puerto de healthcheck se abre primero para que Render detecte el servicio pronto.
  const server = startHealthServer();
  const services = createAppServices(config);

  // Crea el esquema (tablas) antes de iniciar el cliente de Discord y el worker.
  await services.database.init();

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  });
  const context: BotContext = { ...services, client };

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info('Bot conectado a Discord', {
      user: readyClient.user.tag,
      guilds: readyClient.guilds.cache.size,
    });
    try {
      await registerGuildCommands(config);
    } catch (error) {
      logger.error('No se pudieron registrar los Slash Commands al iniciar', { error });
    }
  });

  client.on(Events.Error, (error) => {
    logger.error('Error del cliente de Discord', { error });
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const command = commandCollection.get(interaction.commandName);
    if (!command) {
      logger.warn('Se recibió un comando desconocido', { command: interaction.commandName });
      return;
    }

    try {
      await command.execute(interaction, context);
    } catch (error) {
      await replyWithError(interaction, error);
    }
  });

  client.on(Events.GuildMemberAdd, async (member) => {
    try {
      const channel = await client.channels.fetch(config.welcomeChannelId);
      if (!channel || !channel.isSendable()) {
        logger.warn('Canal de bienvenida inválido; no se envió la bienvenida', {
          channelId: config.welcomeChannelId,
        });
        return;
      }
      await channel.send({
        embeds: [buildWelcomeEmbed(member)],
        allowedMentions: { users: [member.id] },
      });
      logger.info('Bienvenida enviada', { userId: member.id, guildId: member.guild.id });
    } catch (error) {
      logger.error('Falló el mensaje de bienvenida', { error });
    }
  });

  await client.login(config.discordToken);

  const worker = new MatchWorker({
    client,
    context,
    channelId: config.discordChannelId,
    intervalMs: config.pollIntervalMs,
    historyCount: config.matchHistoryCount,
  });
  worker.start();

  const shutdown = (signal: string): void => {
    logger.info(`Recibida señal ${signal}; cerrando el bot`);
    worker.stop();
    server.close();
    void (async () => {
      await services.database.close().catch(() => undefined);
      await client.destroy().catch(() => undefined);
      process.exit(0);
    })();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  logger.error('Error fatal al iniciar el bot', { error });
  process.exit(1);
});
