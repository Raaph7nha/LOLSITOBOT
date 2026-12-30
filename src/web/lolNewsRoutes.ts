import type { IncomingMessage, ServerResponse } from 'node:http';
import { LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID } from '../config/constants.js';
import { logger } from '../utils/logger.js';
import type { LolNewsAnnouncement } from '../types/app.js';
import { publicarNoticiaPruebaLolNews } from '../workers/lolNewsWorker.js';
import { requireAdmin, type AdminActor } from './adminRoutes.js';
import type { WebContext } from './context.js';
import { HttpError, readJsonBody, sendJson } from './http.js';

/**
 * API del sistema de anuncios automáticos de noticias de League of Legends
 * del panel `/admin` (rutas `/api/admin/discord/news*`).
 *
 * Seguridad: idéntica al resto del panel — `requireAdmin` (sesión de
 * `DISCORD_ADMIN_IDS` o header `X-Admin-Token`) y cada acción se audita en
 * `admin_audit_logs`. Las publicaciones SIEMPRE llevan
 * `allowedMentions: { parse: [] }` (nadie recibe ping).
 *
 * Endpoints:
 * - `GET  /api/admin/discord/news`: estado del worker (toggle, última
 *   revisión, último resultado, conteos por estado, últimos anuncios y canal
 *   activo con su origen).
 * - `POST /api/admin/discord/news/toggle`: activa/desactiva el worker.
 * - `POST /api/admin/discord/news/channel`: cambia el canal de anuncios
 *   (feature_key `lol_news` de `bot_channels`).
 * - `POST /api/admin/discord/news/sync`: fuerza una revisión inmediata
 *   (`tick()` del worker; respeta el toggle y los topes de publicación).
 * - `POST /api/admin/discord/news/test`: publica una PRUEBA (noticia más
 *   reciente con footer de prueba) sin registrarla en la BD.
 */

/** Un anuncio serializado para el panel (mismos campos que el dominio). */
function serializarAnuncio(anuncio: LolNewsAnnouncement): LolNewsAnnouncement {
  return anuncio;
}

/** Valida que el body traiga un snowflake de canal de Discord plausible. */
function validarSnowflakeCanal(valor: unknown): string {
  if (typeof valor !== 'string' || !/^\d{17,20}$/.test(valor.trim())) {
    throw new HttpError(
      400,
      'canal_invalido',
      'El campo "channelId" debe ser un ID de canal de Discord válido (17-20 dígitos).',
    );
  }
  return valor.trim();
}

/**
 * `GET /api/admin/discord/news`: estado completo del sistema de anuncios
 * para pintar la sección del panel.
 */
export async function handleAdminNewsGet(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  requireAdmin(ctx, req);
  const database = ctx.services.database;
  const [estado, conteos, ultimos, canal] = await Promise.all([
    database.obtenerEstadoLolNews(),
    database.contarLolNewsPorEstado(),
    database.listarLolNewsAnnouncements(10),
    database.getBotChannel('lol_news').catch(() => null),
  ]);
  sendJson(res, 200, {
    estado,
    conteos,
    ultimos: ultimos.map(serializarAnuncio),
    canal: {
      // El canal activo: override del admin (bot_channels) o el fijo por
      // defecto 1557863305224388648. NUNCA son los canales de reportes ni el
      // chat general.
      channelId: canal?.channelId ?? LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID,
      origen: canal ? 'config' : 'default',
    },
    canalPorDefecto: LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID,
  });
}

/**
 * `POST /api/admin/discord/news/toggle`: activa/desactiva el worker de
 * noticias. Body: `{ enabled: boolean }`. Audita `toggle_noticias_lol`.
 */
export async function handleAdminNewsToggle(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const body = await readJsonBody(req, 4 * 1024);
  if (typeof body.enabled !== 'boolean') {
    throw new HttpError(400, 'campo_invalido', 'El campo "enabled" debe ser booleano.');
  }
  const anterior = await ctx.services.database.obtenerEstadoLolNews();
  const estado = await ctx.services.database.guardarEstadoLolNews({
    enabled: body.enabled,
    lastRunAt: anterior.lastRunAt,
    lastResult: anterior.lastResult,
  });
  await auditar(ctx, actor, 'toggle_noticias_lol', {
    enabled: body.enabled,
    anterior: anterior.enabled,
  });
  sendJson(res, 200, { ok: true, estado });
}

/**
 * `POST /api/admin/discord/news/channel`: cambia el canal de anuncios
 * (`bot_channels` → `lol_news`). Body: `{ channelId: string }`. Audita
 * `canal_noticias_lol`.
 */
export async function handleAdminNewsChannel(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const body = await readJsonBody(req, 4 * 1024);
  const channelId = validarSnowflakeCanal(body.channelId);
  await ctx.services.database.setBotChannel(
    'lol_news',
    ctx.config.discordGuildId,
    channelId,
    false,
  );
  await auditar(ctx, actor, 'canal_noticias_lol', { channelId });
  sendJson(res, 200, { ok: true, canal: { channelId, origen: 'config' } });
}

/**
 * `POST /api/admin/discord/news/sync`: fuerza una revisión inmediata
 * (mismo `tick()` del intervalo: respeta el toggle, la deduplicación y el
 * tope por ciclo). Audita `sync_noticias_lol`.
 */
export async function handleAdminNewsSync(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const worker = ctx.lolNewsWorker;
  if (!worker) {
    throw new HttpError(
      503,
      'worker_no_disponible',
      'El worker de noticias aún no está disponible (¿arrancando?).',
    );
  }
  await auditar(ctx, actor, 'sync_noticias_lol', {});
  // El tick captura sus propios errores y guarda el diagnóstico en
  // `lol_news_state`; aquí solo se propaga un fallo catastrófico imprevisto.
  await worker.tick();
  const estado = await ctx.services.database.obtenerEstadoLolNews();
  sendJson(res, 200, { ok: true, estado });
}

/**
 * `POST /api/admin/discord/news/test`: publica una PRUEBA en el canal de
 * anuncios con la noticia más reciente (footer 🧪; no se registra en la BD).
 * Body opcional: `{ channelId?: string }`. Audita `prueba_noticias_lol`.
 */
export async function handleAdminNewsTest(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const body = await readJsonBody(req, 4 * 1024);
  const channelId =
    body.channelId === undefined || body.channelId === null
      ? null
      : validarSnowflakeCanal(body.channelId);
  if (!ctx.client) {
    throw new HttpError(
      503,
      'sin_cliente_discord',
      'El cliente de Discord aún no está conectado.',
    );
  }
  await auditar(ctx, actor, 'prueba_noticias_lol', { channelId });
  const resultado = await publicarNoticiaPruebaLolNews({
    client: ctx.client,
    database: ctx.services.database,
    channelId,
  });
  if (!resultado.ok) {
    throw new HttpError(
      502,
      'prueba_fallida',
      resultado.error ?? 'No se pudo publicar la prueba.',
    );
  }
  sendJson(res, 200, { ok: true, titulo: resultado.titulo });
}

/** Audita una acción del panel de noticias (nunca rompe la respuesta). */
async function auditar(
  ctx: WebContext,
  actor: AdminActor,
  action: string,
  detalle: Record<string, unknown>,
): Promise<void> {
  try {
    await ctx.services.database.registrarAuditAdmin({
      actorId: actor.id,
      actorName: actor.nombre,
      action,
      detailJson: detalle,
    });
  } catch (error) {
    logger.error('No se pudo auditar una acción de noticias de LoL', {
      actorId: actor.id,
      action,
      error,
    });
  }
}
