import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Client } from 'discord.js';
import type { AppConfig } from '../config/env.js';
import type { AppServices } from '../services/index.js';
import type { LolNewsWorker } from '../workers/lolNewsWorker.js';
import { logger } from '../utils/logger.js';
import type { WebContext } from './context.js';
import { HttpError, sendError } from './http.js';
import { handleClashConfirm, handleClashCurrent, handleClashReset } from './clashRoutes.js';
import {
  handleDiscordCallback,
  handleDiscordLogin,
  handleLogout,
  handleMe,
} from './authRoutes.js';
import { handleLeaderboard, handlePosts, handlePublishRanking } from './apiRoutes.js';
import {
  handleProfileBioUpdate,
  handleProfilesDetail,
  handleProfilesList,
} from './profileRoutes.js';
import {
  handleAdminActions,
  handleAdminChannels,
  handleAdminDeleteMessage,
  handleAdminMessagesList,
  handleAdminSendMessage,
} from './adminRoutes.js';
import { handleAdminSoundboardSounds, handleAdminStickers } from './adminMediaRoutes.js';
import {
  handleAdminWelcomeGet,
  handleAdminWelcomeSave,
  handleAdminWelcomeTest,
} from './welcomeRoutes.js';
import {
  handleAdminNewsChannel,
  handleAdminNewsGet,
  handleAdminNewsSync,
  handleAdminNewsTest,
  handleAdminNewsToggle,
} from './lolNewsRoutes.js';
import { isSpaAvailable, tryServeStatic } from './static.js';

/**
 * Servidor HTTP del bot + portal web LIGOLEYEN (Fase 1).
 *
 * Sustituye al healthcheck anterior conservando su contrato (Render):
 * `GET /` y `GET /health` responden 200 `{"status":"ok"}`. Encima expone la
 * API REST del portal bajo `/api/*` con CORS restringido a `WEB_ORIGIN` y
 * `credentials: true`:
 *
 * - `/api/auth/discord` · `/api/auth/discord/callback` · `/api/auth/me` ·
 *   `/api/auth/logout` (el callback también vive en `/api/auth/callback`:
 *   alias de compatibilidad con la URI registrada en el application de
 *   Discord, ver `construirRutas`)
 * - `/api/leaderboard` · `/api/posts` · `/api/posts/publish-ranking`
 * - `/api/profiles` · `/api/profiles/:discordId` · `/api/profiles/bio`
 *   (sección pública de Perfiles y Scouting de la comunidad; `bio` es la
 *   única ruta de escritura y exige sesión del portal)
 * - `/api/clash/current` · `/api/clash/confirm` · `/api/clash/reset`
 *
 * El cliente de Discord se adjunta con `setClient` en cuanto `index.ts` lo
 * construye (el servidor ya está escuchando para el healthcheck).
 *
 * Fase 2 (portal web LIGOLEYEN): si existe `web/dist` (build del frontend
 * React), el mismo proceso sirve la SPA estática en todas las rutas no-`/api`
 * (`tryServeStatic`), de modo que Render aloja bot + portal sin costo extra.
 * Sin build del frontend se conserva el contrato histórico (`GET /` → JSON).
 */

type ManejadorRuta = (ctx: WebContext, req: IncomingMessage, res: ServerResponse) => Promise<void>;

export interface Ruta {
  method: string;
  path: string;
  handler: ManejadorRuta;
  /**
   * true = la ruta coincide por PREFIJO (para rutas con parámetro al final,
   * p. ej. `DELETE /api/admin/discord/messages/:messageId`); el handler
   * recibe el segmento restante en `req` vía la constante exportada.
   */
  prefijo?: boolean;
}

/** Prefijo de las rutas de mensajes del panel admin (con `messageId` al final). */
export const RUTA_ADMIN_MESSAGES_PREFIX = '/api/admin/discord/messages/';

/** Segmento final de una ruta admin por prefijo (messageId); '' si no hay. */
export function segmentoFinalRuta(pathname: string, prefix: string): string {
  return decodeURIComponent(pathname.slice(prefix.length));
}

/**
 * Ruta `GET /api/...` → handler (tablas de auth, API pública, Clash y admin).
 * Exportada para que las pruebas verifiquen el montaje de las rutas (p. ej.
 * el alias del callback OAuth2 en `/api/auth/callback`).
 */
export function construirRutas(): Ruta[] {
  return [
    // ── Autenticación ligera con Discord OAuth2 ──
    { method: 'GET', path: '/api/auth/discord', handler: handleDiscordLogin },
    { method: 'GET', path: '/api/auth/discord/callback', handler: handleDiscordCallback },
    // Alias de compatibilidad del callback: la URI de redirección registrada
    // en el application de Discord puede ser `/api/auth/callback` (sin el
    // segmento `/discord`). Ambas rutas ejecutan EL MISMO handler (validación
    // del `state` de la cookie `lolsito_oauth_state`, intercambio del `code`,
    // firma de la cookie de sesión HttpOnly/Secure/SameSite=Lax/Path=/ y
    // redirect al portal), de modo que el login NO devuelve 404 con ninguna
    // de las dos URIs registradas.
    { method: 'GET', path: '/api/auth/callback', handler: handleDiscordCallback },
    { method: 'GET', path: '/api/auth/me', handler: handleMe },
    { method: 'POST', path: '/api/auth/logout', handler: handleLogout },
    // ── API pública del portal ──
    { method: 'GET', path: '/api/leaderboard', handler: handleLeaderboard },
    { method: 'GET', path: '/api/posts', handler: handlePosts },
    // ── Sección pública de Perfiles y Scouting de la comunidad ──
    // Orden: las rutas exactas van ANTES que la de prefijo `/api/profiles/`
    // (el router usa la PRIMERA coincidencia): `/api/profiles` (listado) y
    // `/api/profiles/bio` (bio propia, protegida) no deben ser capturadas por
    // la ruta de detalle por prefijo.
    { method: 'GET', path: '/api/profiles', handler: handleProfilesList },
    { method: 'POST', path: '/api/profiles/bio', handler: handleProfileBioUpdate },
    {
      method: 'GET',
      path: '/api/profiles/',
      prefijo: true,
      handler: (ctx, req, res) => {
        const discordId = segmentoFinalRuta(
          new URL(req.url ?? '/', 'http://localhost').pathname,
          '/api/profiles/',
        );
        return handleProfilesDetail(ctx, req, res, discordId);
      },
    },
    // ── API protegida ──
    { method: 'POST', path: '/api/posts/publish-ranking', handler: handlePublishRanking },
    // ── Clash 5/5 del roster web ──
    { method: 'GET', path: '/api/clash/current', handler: handleClashCurrent },
    { method: 'POST', path: '/api/clash/confirm', handler: handleClashConfirm },
    { method: 'POST', path: '/api/clash/reset', handler: handleClashReset },
    // ── Panel de administración (`/api/admin/discord/*`, solo DISCORD_ADMIN_IDS) ──
    { method: 'GET', path: '/api/admin/discord/channels', handler: handleAdminChannels },
    { method: 'GET', path: '/api/admin/discord/messages', handler: handleAdminMessagesList },
    { method: 'POST', path: '/api/admin/discord/messages', handler: handleAdminSendMessage },
    {
      method: 'DELETE',
      path: RUTA_ADMIN_MESSAGES_PREFIX,
      prefijo: true,
      handler: (ctx, req, res) => {
        const messageId = segmentoFinalRuta(new URL(req.url ?? '/', 'http://localhost').pathname, RUTA_ADMIN_MESSAGES_PREFIX);
        return handleAdminDeleteMessage(ctx, req, res, messageId);
      },
    },
    { method: 'POST', path: '/api/admin/discord/actions', handler: handleAdminActions },
    // ── Carga masiva de stickers y sonidos de soundboard (panel /admin) ──
    { method: 'POST', path: '/api/admin/discord/stickers', handler: handleAdminStickers },
    {
      method: 'POST',
      path: '/api/admin/discord/soundboard-sounds',
      handler: handleAdminSoundboardSounds,
    },
    // ── Configurador de tarjeta de bienvenida (panel /admin) ──
    { method: 'GET', path: '/api/admin/discord/welcome', handler: handleAdminWelcomeGet },
    { method: 'POST', path: '/api/admin/discord/welcome', handler: handleAdminWelcomeSave },
    { method: 'POST', path: '/api/admin/discord/welcome/test', handler: handleAdminWelcomeTest },
    // ── Anuncios automáticos de noticias de League of Legends (panel /admin) ──
    { method: 'GET', path: '/api/admin/discord/news', handler: handleAdminNewsGet },
    { method: 'POST', path: '/api/admin/discord/news/toggle', handler: handleAdminNewsToggle },
    { method: 'POST', path: '/api/admin/discord/news/channel', handler: handleAdminNewsChannel },
    { method: 'POST', path: '/api/admin/discord/news/sync', handler: handleAdminNewsSync },
    { method: 'POST', path: '/api/admin/discord/news/test', handler: handleAdminNewsTest },
  ];
}

/** Cabeceras CORS para `WEB_ORIGIN` con credenciales (cookies de sesión). */
function aplicarCors(ctx: WebContext, res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', ctx.config.webOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
}

/** Preflight OPTIONS para `/api/*`: métodos/headers permitidos + caché 24 h. */
function manejarPreflightCors(ctx: WebContext, res: ServerResponse): void {
  aplicarCors(ctx, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Admin-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.writeHead(204);
  res.end();
}

export interface WebServer {
  /** Servidor HTTP ya escuchando (healthcheck + API REST). */
  server: Server;
  /** Adjunta el cliente de Discord cuando `index.ts` lo construye. */
  setClient(client: Client): void;
  /** Adjunta el worker de noticias de LoL (para forzar revisiones desde /admin). */
  setLolNewsWorker(worker: LolNewsWorker): void;
  /** Cierra el servidor (shutdown graceful). */
  close(): void;
}

/**
 * Crea y arranca el servidor HTTP en `PORT` (0.0.0.0, mismo contrato que el
 * healthcheck histórico). Las rutas `/api/*` reciben el contexto compartido;
 * cualquier otra ruta conserva el 404 JSON anterior.
 */
export function startWebServer(deps: { config: AppConfig; services: AppServices }): WebServer {
  const ctx: WebContext = { config: deps.config, services: deps.services, client: null };
  const rutas = construirRutas();
  const port = Number(process.env.PORT || 3000);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    // Healthcheck histórico (Render): GET /health → 200 {"status":"ok"}.
    if (req.method === 'GET' && pathname === '/health') {
      const body = JSON.stringify({ status: 'ok' });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (pathname.startsWith('/api')) {
      aplicarCors(ctx, res);
      if (req.method === 'OPTIONS') {
        manejarPreflightCors(ctx, res);
        return;
      }

      const method = req.method ?? 'GET';
      const route = rutas.find(
        (candidate) =>
          candidate.method === method &&
          (candidate.prefijo ? pathname.startsWith(candidate.path) : candidate.path === pathname),
      );
      if (!route) {
        sendError(res, 404, 'not_found');
        return;
      }

      route
        .handler(ctx, req, res)
        .catch((error: unknown) => {
          if (error instanceof HttpError) {
            if (!res.headersSent) sendError(res, error.status, error.code, error.message);
            return;
          }
          logger.error('Fallo interno en la API del portal web', {
            method,
            path: pathname,
            error,
          });
          if (!res.headersSent) sendError(res, 500, 'internal_error');
        });
      return;
    }

    // Fase 2 (portal web LIGOLEYEN): la SPA compilada (`web/dist`) se sirve
    // desde este mismo proceso en las rutas no-`/api`. Si no existe el build,
    // se conserva el contrato histórico: GET / → {"status":"ok"}, resto 404.
    void tryServeStatic(req, res, pathname)
      .then((handled) => {
        if (handled) return;
        if (req.method === 'GET' && pathname === '/') {
          const body = JSON.stringify({ status: 'ok' });
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
          return;
        }
        sendError(res, 404, 'not_found');
      })
      .catch((error: unknown) => {
        logger.error('Fallo sirviendo la SPA estática del portal', { path: pathname, error });
        if (!res.headersSent) sendError(res, 500, 'internal_error');
      });
  });

  server.on('error', (error) => {
    logger.error('Error en el servidor web', { error });
  });

  server.listen(port, '0.0.0.0', () => {
    logger.info('Servidor web escuchando (healthcheck + API + SPA del portal)', {
      port,
      host: '0.0.0.0',
      webOrigin: ctx.config.webOrigin,
      spa: isSpaAvailable(),
    });
  });

  return {
    server,
    setClient(client) {
      ctx.client = client;
    },
    setLolNewsWorker(worker) {
      ctx.lolNewsWorker = worker;
    },
    close() {
      server.close();
    },
  };
}
