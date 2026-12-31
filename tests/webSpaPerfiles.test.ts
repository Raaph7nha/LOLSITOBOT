import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tryServeStatic } from '../src/web/static.js';

/**
 * Fallback SPA del servidor para la sección pública de Perfiles y Scouting
 * (`/perfiles` y `/perfiles/:discordId`): una petición directa —incluido HEAD
 * y sin cookie de sesión (recarga en incógnito)— debe responder 200 OK con el
 * HTML de la app, SIN redirigir a login: la sección es pública y el shell de
 * React decide entre listado y detalle según el pathname.
 */

/** HTML mínimo que simula el `index.html` emitido por Vite. */
const HTML_FALSO =
  '<!doctype html><html lang="es"><head><title>LOLSITOBOT</title></head><body><div id="root"></div></body></html>';

interface RespuestaCapturada {
  status?: number;
  cabeceras: Record<string, unknown>;
  cuerpo?: string | Buffer;
}

/** Peticiones mínimas: `tryServeStatic` solo lee `method` y `headers.accept`. */
function crearPeticion(metodo: string, accept?: string): IncomingMessage {
  const headers: Record<string, string> = {};
  if (accept !== undefined) headers.accept = accept;
  return { method: metodo, headers } as unknown as IncomingMessage;
}

/** Respuesta que captura status, cabeceras y cuerpo sin escribir a la red. */
function crearRespuesta(): { res: ServerResponse; captura: RespuestaCapturada } {
  const captura: RespuestaCapturada = { cabeceras: {} };
  const res = {
    writeHead: (status: number, cabeceras: Record<string, unknown> = {}) => {
      captura.status = status;
      captura.cabeceras = cabeceras;
      return res;
    },
    end: (cuerpo?: string | Buffer) => {
      captura.cuerpo = cuerpo;
    },
  } as unknown as ServerResponse;
  return { res, captura };
}

describe('fallback SPA de la sección pública /perfiles', () => {
  /** Raíz temporal que hace de `web/dist` durante las pruebas. */
  let raizSpa: string;

  beforeAll(async () => {
    raizSpa = await mkdtemp(path.join(tmpdir(), 'spa-perfiles-'));
    await writeFile(path.join(raizSpa, 'index.html'), HTML_FALSO, 'utf8');
  });

  afterAll(async () => {
    await rm(raizSpa, { recursive: true, force: true });
  });

  it('GET /perfiles responde 200 con el HTML de la app (carga directa sin sesión)', async () => {
    const { res, captura } = crearRespuesta();
    const handled = await tryServeStatic(
      crearPeticion('GET', 'text/html,application/xhtml+xml'),
      res,
      '/perfiles',
      raizSpa,
    );
    expect(handled).toBe(true);
    expect(captura.status).toBe(200);
    expect(captura.cabeceras['Content-Type']).toBe('text/html; charset=utf-8');
    expect(captura.cuerpo?.toString()).toBe(HTML_FALSO);
    // Sin redirección a login: ninguna cabecera Location y estado 200.
    expect(captura.cabeceras['Location']).toBeUndefined();
    expect(captura.cabeceras['location']).toBeUndefined();
  });

  it('GET /perfiles/:discordId responde 200 (recarga directa del detalle)', async () => {
    const { res, captura } = crearRespuesta();
    const handled = await tryServeStatic(
      crearPeticion('GET', 'text/html'),
      res,
      '/perfiles/1557880079407906909',
      raizSpa,
    );
    expect(handled).toBe(true);
    expect(captura.status).toBe(200);
    expect(captura.cabeceras['Content-Type']).toBe('text/html; charset=utf-8');
    expect(captura.cuerpo?.toString()).toBe(HTML_FALSO);
    expect(captura.cabeceras['Location']).toBeUndefined();
  });

  it('HEAD /perfiles responde 200 con cabeceras HTML y cuerpo vacío', async () => {
    const { res, captura } = crearRespuesta();
    const handled = await tryServeStatic(crearPeticion('HEAD', 'text/html'), res, '/perfiles', raizSpa);
    expect(handled).toBe(true);
    expect(captura.status).toBe(200);
    expect(captura.cuerpo).toBeUndefined();
  });

  it('GET /perfiles sin cabecera Accept (curl) también cae al HTML de la app', async () => {
    const { res, captura } = crearRespuesta();
    const handled = await tryServeStatic(crearPeticion('GET'), res, '/perfiles', raizSpa);
    expect(handled).toBe(true);
    expect(captura.status).toBe(200);
    expect(captura.cuerpo?.toString()).toBe(HTML_FALSO);
  });

  it('GET /perfiles/ con barra final responde 200 (normalización de ruta)', async () => {
    const { res, captura } = crearRespuesta();
    const handled = await tryServeStatic(crearPeticion('GET', 'text/html'), res, '/perfiles/', raizSpa);
    expect(handled).toBe(true);
    expect(captura.status).toBe(200);
    expect(captura.cuerpo?.toString()).toBe(HTML_FALSO);
  });

  it('un asset inexistente bajo /perfiles con extensión no cae al HTML', async () => {
    const { res, captura } = crearRespuesta();
    const handled = await tryServeStatic(
      crearPeticion('GET'),
      res,
      '/perfiles/assets/inexistente.js',
      raizSpa,
    );
    expect(handled).toBe(false);
    expect(captura.status).toBeUndefined();
  });
});