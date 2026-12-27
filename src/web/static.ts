import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { logger } from '../utils/logger.js';

/**
 * Servidor de la SPA estática del portal web LIGOLEYEN (Fase 2).
 *
 * El mismo proceso HTTP que ya sirve `/health` y `/api/*` aloja el frontend
 * compilado (`web/dist`) en cualquier otra ruta GET/HEAD: así el servicio de
 * Render publica bot + portal completo sin costo adicional. Si `web/dist` no
 * existe (deploy sin build del frontend), `isSpaAvailable()` devuelve false y
 * el router conserva el contrato histórico (healthcheck JSON / 404 JSON).
 *
 * La ruta raíz se resuelve desde `import.meta.url`, no desde el cwd: funciona
 * igual ejecutando el código fuente con tsx (`src/web/`) o el compilado
 * (`dist/web/`), porque ambos viven un nivel por debajo de la raíz del repo.
 */

/** Raíz absoluta de `web/dist`, resuelta desde este módulo. */
const SPA_ROOT = fileURLToPath(new URL('../../web/dist', import.meta.url));

/** ¿Existe el build de la SPA (`web/dist/index.html`)? */
export function isSpaAvailable(): boolean {
  try {
    return existsSync(path.join(SPA_ROOT, 'index.html'));
  } catch {
    return false;
  }
}

/** MIME types de los assets que emite Vite (más extras habituales). */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

/** ¿El header `Accept` pide explícitamente HTML (navegación de página)? */
function aceptaHtml(accept: string | string[] | undefined): boolean {
  if (!accept) return false;
  const value = Array.isArray(accept) ? accept.join(',') : accept;
  return value
    .split(',')
    .some((part) => part.split(';')[0]?.trim().toLowerCase() === 'text/html');
}

/**
 * Resuelve `pathname` dentro de `web/dist` evitando path traversal. Devuelve
 * null si la ruta decodificada sale de la raíz (se responde 400).
 */
function resolverRutaSegura(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  // Rechazo explícito de segmentos `..`: `path.normalize` los colapsa de
  // forma distinta en win32 (no puede escapar de la raíz) y POSIX (los
  // conserva), así que la guarda se hace antes y se aplica igual en ambos.
  if (decoded.split(/[/\\]/).some((segment) => segment === '..')) {
    return null;
  }
  const relative = path.normalize(decoded).replace(/^[\/\\]+/, '');
  const candidate = path.resolve(SPA_ROOT, relative);
  if (candidate !== SPA_ROOT && !candidate.startsWith(SPA_ROOT + path.sep)) {
    return null;
  }
  return candidate;
}

async function statOrNull(target: string) {
  try {
    return await stat(target);
  } catch {
    return null;
  }
}

/**
 * Sirve `pathname` desde `web/dist` cuando aplica (GET/HEAD). Devuelve true si
 * la respuesta ya fue escrita; false si el router debe decidir (404 JSON o
 * healthcheck histórico). Rutas inexistentes sin extensión o con `Accept:
 * text/html` caen al `index.html` (router SPA); el resto recibe 404 del router.
 */
export async function tryServeStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  if ((method !== 'GET' && method !== 'HEAD') || !isSpaAvailable()) {
    return false;
  }

  const resolved = resolverRutaSegura(pathname);
  if (resolved === null) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(method === 'HEAD' ? undefined : 'Ruta inválida.');
    return true;
  }

  let filePath = resolved;
  let stats = await statOrNull(filePath);
  if (stats?.isDirectory()) {
    filePath = path.join(filePath, 'index.html');
    stats = await statOrNull(filePath);
  }

  const requestExtension = path.extname(resolved).toLowerCase();
  if (!stats?.isFile()) {
    // Fallback de router SPA: solo navegación HTML o rutas sin extensión.
    if (!aceptaHtml(req.headers.accept) && requestExtension !== '') return false;
    filePath = path.join(SPA_ROOT, 'index.html');
    stats = await statOrNull(filePath);
    if (!stats?.isFile()) return false;
  }

  const servedExtension = path.extname(filePath).toLowerCase();
  const underAssets = filePath.startsWith(path.join(SPA_ROOT, 'assets') + path.sep);
  const cacheControl = underAssets
    ? 'public, max-age=31536000, immutable'
    : servedExtension === '.html'
      ? 'no-cache'
      : 'public, max-age=3600';

  let body: Buffer;
  try {
    body = await readFile(filePath);
  } catch (error) {
    logger.error('Fallo leyendo un asset de la SPA estática', { filePath, error });
    return false;
  }

  res.writeHead(200, {
    'Content-Type': MIME_TYPES[servedExtension] ?? 'application/octet-stream',
    'Content-Length': body.byteLength,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(method === 'HEAD' ? undefined : body);
  return true;
}
