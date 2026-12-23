import { Client } from 'discord.js';
import { loadConfig } from '../config/env.js';
import { BotDatabase } from '../db/database.js';
import { CacheService } from '../services/cacheService.js';
import { DdragonService } from '../services/ddragonService.js';
import {
  runForumGalleryBackfill,
  BACKFILL_DEFAULT_LIMIT,
} from '../services/forumBackfillService.js';
import { logger, setLogLevel } from '../utils/logger.js';

/**
 * CLI del backfill ÚNICO e idempotente del historial de LOLSITO hacia el Canal
 * de Foro en modo galería (`FORUM_GALLERY_CHANNEL_ID`): misma lógica que el
 * comando admin `/migrar-galeria`, para lanzarlo desde la consola de Render
 * sin depender del menú `/` de Discord:
 *
 * ```bash
 * npm run backfill:forum              # migra hasta 30 registros (default)
 * npm run backfill:forum -- --limit=100
 * ```
 *
 * Lee `ai_roast_logs WHERE forum_thread_id IS NULL ORDER BY created_at ASC`,
 * publica cada registro en el foro con una pausa segura de 3000 ms entre
 * hilos (rate limits de Discord) y guarda el `forum_thread_id` tras cada
 * creación exitosa. Re-ejecutar nunca duplica. Los canales fijos de
 * Clash/Info/Chat no se tocan y `.env` no requiere cambios.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  // `--limit=N` (u otros argumentos numéricos) opcional; default 30.
  const limitArg = process.argv
    .map((arg) => /^--limit=(\d+)$/.exec(arg)?.[1])
    .find((value): value is string => Boolean(value));
  const limit = limitArg ? Number.parseInt(limitArg, 10) : BACKFILL_DEFAULT_LIMIT;

  const database = new BotDatabase(config.databaseUrl);
  await database.init(); // esquema idempotente (forum_thread_id, etc.)
  const ddragon = new DdragonService(new CacheService(database), config.lolLocale);

  if (!config.forumGalleryChannelId) {
    logger.error(
      'FORUM_GALLERY_CHANNEL_ID no está configurado; el backfill no tiene destino de foro.',
    );
    await database.close().catch(() => undefined);
    process.exitCode = 1;
    return;
  }

  // Cliente mínimo: no se necesitan intents (las publicaciones son vía REST).
  const client = new Client({ intents: [] });
  await client.login(config.discordToken);

  try {
    const summary = await runForumGalleryBackfill(
      { client, config, database, ddragon },
      { limit },
    );
    if (!summary.forumConfigured) {
      console.log('⚠️ FORUM_GALLERY_CHANNEL_ID no configurado; nada que migrar.');
      process.exitCode = 1;
      return;
    }
    console.log(
      `✅ Backfill al foro: ${summary.published} publicados, ${summary.failed} fallidos, ` +
        `${summary.scanned} procesados (límite ${limit}), ${summary.remaining} pendientes.`,
    );
    if (summary.remaining > 0) {
      console.log(
        '↻ Quedan registros históricos por migrar: vuelve a ejecutar el comando para continuar (es idempotente).',
      );
    }
  } finally {
    await client.destroy().catch(() => undefined);
    await database.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  logger.error('Falló el backfill CLI del foro de galería', { error });
  console.error('❌', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});