import type { Client } from 'discord.js';
import type { AppConfig } from '../config/env.js';
import type { AppServices } from '../services/index.js';
import type { LolNewsWorker } from '../workers/lolNewsWorker.js';

/**
 * Dependencias compartidas por las rutas REST del portal web LIGOLEYEN.
 *
 * El `client` de Discord se adjunta después de construirlo (el servidor HTTP
 * abre antes para que Render detecte el servicio pronto); las rutas que
 * publican mensajes lo leen en el momento del request y devuelven 503 si aún
 * no está disponible.
 */
export interface WebContext {
  config: AppConfig;
  services: AppServices;
  /** Cliente de Discord (null hasta que `index.ts` lo adjunta tras crearlo). */
  client: Client | null;
  /**
   * Worker de noticias de LoL (adjuntado por `index.ts` tras arrancarlo); las
   * rutas `/api/admin/discord/news*` lo usan para forzar una revisión.
   */
  lolNewsWorker?: LolNewsWorker;
}

/** ¿El cliente de Discord ya está disponible para publicar? */
export function hasDiscordClient(ctx: WebContext): ctx is WebContext & { client: Client } {
  return ctx.client !== null;
}