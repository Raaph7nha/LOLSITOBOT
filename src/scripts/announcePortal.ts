import { Client } from 'discord.js';
import {
  buildAnnouncementContent,
  buildPortalAnnouncementEmbed,
  ONE_SHOT_CACHE_KEY,
  ONE_SHOT_TTL_SECONDS,
  type OneShotRecord,
} from '../commands/anunciar-portal.js';
import { loadConfig } from '../config/env.js';
import { BotDatabase } from '../db/database.js';
import { CacheService } from '../services/cacheService.js';
import { logger, setLogLevel } from '../utils/logger.js';

/**
 * Fallback CLI del anuncio one-shot del portal web LIGOLEYEN.
 *
 * Publica el MISMO mensaje que `/anunciar-portal` (contenido `@everyone` +
 * embed dorado + `allowedMentions: { parse: ['everyone'] }`) en el canal de
 * información (`config.infoChannelId`, que resuelve al canal fijo
 * `1557863302510411829` salvo override por env), para poder lanzarlo desde la
 * consola de Render sin depender del menú `/` de Discord:
 *
 * ```bash
 * node dist/scripts/announcePortal.js            # respeta el guard one-shot
 * node dist/scripts/announcePortal.js --repetir  # fuerza la republicación
 * ```
 *
 * El guard one-shot vive en Neon (`api_cache`, misma clave que el comando
 * slash): si el anuncio ya se publicó por cualquier vía, este script se niega
 * a repostar salvo `--repetir` (u `--force`). Ningún otro canal fijo se toca.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  const repetir = process.argv.includes('--repetir') || process.argv.includes('--force');

  // Guard one-shot compartido con el comando slash (mismo registro en Neon).
  const database = new BotDatabase(config.databaseUrl);
  await database.init(); // esquema idempotente (api_cache) para el guard
  const cache = new CacheService(database);

  if (!repetir) {
    const previous = await cache.get<OneShotRecord>(ONE_SHOT_CACHE_KEY).catch(() => null);
    if (previous) {
      logger.error(
        'El anuncio del portal ya fue publicado (guard one-shot). Usa --repetir para forzar la republicación.',
        {
          announcedAt: previous.announcedAt,
          channelId: previous.channelId,
          messageId: previous.messageId,
        },
      );
      await database.close();
      process.exitCode = 1;
      return;
    }
  }

  // Cliente mínimo: no se necesitan intents (el envío es por ID de canal vía REST).
  const client = new Client({ intents: [] });
  await client.login(config.discordToken);

  try {
    const channel = await client.channels.fetch(config.infoChannelId);
    if (!channel || !channel.isSendable()) {
      throw new Error(
        `El canal de información ${config.infoChannelId} no existe o no admite mensajes.`,
      );
    }

    const message = await channel.send({
      content: buildAnnouncementContent(),
      embeds: [buildPortalAnnouncementEmbed()],
      allowedMentions: { parse: ['everyone'] },
    });

    await cache
      .set(
        ONE_SHOT_CACHE_KEY,
        {
          announcedAt: new Date().toISOString(),
          channelId: message.channelId,
          messageId: message.id,
        },
        ONE_SHOT_TTL_SECONDS,
      )
      .catch((error: unknown) =>
        logger.warn('No se pudo guardar el registro one-shot del anuncio', { error }),
      );

    logger.info('Anuncio one-shot del portal publicado por CLI', {
      channelId: message.channelId,
      messageId: message.id,
      repetir,
    });
    console.log(
      `✅ Anuncio publicado en el canal ${message.channelId} (mensaje ${message.id})${
        repetir ? ' [forzado con --repetir]' : ''
      }`,
    );
  } finally {
    await client.destroy().catch(() => undefined);
    await database.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  logger.error('Falló el anuncio CLI del portal', { error });
  console.error('❌', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});