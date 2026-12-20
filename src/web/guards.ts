import type { IncomingMessage } from 'node:http';
import type { WebContext } from './context.js';
import { HttpError } from './http.js';
import { extractSessionToken, verifySessionToken, type SessionPayload } from './session.js';

/**
 * Guards de autenticación de la API del portal web.
 */

/**
 * Sesión válida desde la cookie `lolsito_session` o desde el header
 * `Authorization: Bearer <token>` (respaldo del front en localStorage);
 * lanza 401 `unauthorized` si falta, está alterada o expiró.
 */
export function requireSession(ctx: WebContext, req: IncomingMessage): SessionPayload {
  const token = extractSessionToken(req);
  const secret = ctx.config.discordClientSecret;
  if (!token || !secret) throw new HttpError(401, 'unauthorized', 'Inicia sesión en el portal.');
  const payload = verifySessionToken(token, secret);
  if (!payload) throw new HttpError(401, 'unauthorized', 'Sesión expirada o inválida.');
  return payload;
}