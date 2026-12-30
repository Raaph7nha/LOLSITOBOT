import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Helpers HTTP compartidos por el router y las rutas del portal web. Módulo
 * independiente (sin imports de rutas) para evitar ciclos de importación.
 */

/** Tamaño máximo del body JSON de los POST (16 KB sobra para los payloads). */
export const MAX_BODY_BYTES = 16 * 1024;

/** Error HTTP controlado: el router lo convierte en `{ error, message }`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'HttpError';
  }
}

/** JSON con `Content-Length`; cierra la respuesta. */
export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** Error JSON uniforme `{ error: code, message? }`. */
export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message?: string,
): void {
  sendJson(res, status, message ? { error: code, message } : { error: code });
}

/**
 * Lee un body JSON con límite de tamaño. Lanza `HttpError` 400/413 ante body
 * vacío, JSON inválido, no-objeto o excesivo. `maxBytes` permite subir el
 * límite en endpoints que aceptan imágenes base64 (panel de administración).
 */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `El body supera el límite de ${Math.ceil(maxBytes / 1024)} KB.`,
      );
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new HttpError(400, 'empty_body', 'Se esperaba un body JSON.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_json', 'El body no es JSON válido.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_body', 'Se esperaba un objeto JSON.');
  }
  return parsed as Record<string, unknown>;
}

/** String trimado de un campo del body; null si no es string o viene vacío. */
export function optionalString(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}