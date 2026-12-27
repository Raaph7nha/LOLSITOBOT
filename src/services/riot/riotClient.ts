import { logger } from '../../utils/logger.js';
import { truncate } from '../../utils/format.js';
import { RiotApiError } from './riotApiError.js';

export interface RiotClientOptions {
  apiKey: string;
  platform: string;
  region: string;
  minRequestIntervalMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) return Math.max(0, (dateMs - nowMs) / 1_000);
  return null;
}

/**
 * Cliente HTTP de Riot Games.
 *
 * - Serializa todas las peticiones (una en vuelo como máximo) para no reventar el límite
 *   de la API Key de desarrollo (20 req/s) y espacia las salidas.
 * - Respeta `Retry-After` en 429/5xx y aplica backoff exponencial con jitter.
 * - Los 4xx no recuperables (400/401/403/404) fallan de inmediato.
 */
export class RiotClient {
  private readonly platformBase: string;
  private readonly regionBase: string;
  private readonly apiKey: string;
  private readonly minRequestIntervalMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: Sleep;
  private readonly random: () => number;
  private readonly now: () => number;

  private queueTail: Promise<void> = Promise.resolve();
  private nextRequestAt = 0;

  constructor(options: RiotClientOptions) {
    this.apiKey = options.apiKey;
    this.platformBase = `https://${options.platform}.api.riotgames.com`;
    this.regionBase = `https://${options.region}.api.riotgames.com`;
    this.minRequestIntervalMs = options.minRequestIntervalMs ?? 60;
    this.maxRetries = options.maxRetries ?? 4;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
  }

  requestPlatform<T>(path: string): Promise<T> {
    return this.enqueue(() => this.executeWithRetry<T>(`${this.platformBase}${path}`, path));
  }

  requestRegional<T>(path: string): Promise<T> {
    return this.enqueue(() => this.executeWithRetry<T>(`${this.regionBase}${path}`, path));
  }

  private enqueue<T>(tarea: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(tarea);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async waitForSlot(): Promise<void> {
    const waitMs = this.nextRequestAt - this.now();
    if (waitMs > 0) await this.sleep(waitMs);
    this.nextRequestAt = this.now() + this.minRequestIntervalMs;
  }

  private async executeWithRetry<T>(url: string, endpoint: string): Promise<T> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      await this.waitForSlot();

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-Riot-Token': this.apiKey,
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (attempt >= this.maxRetries) {
          throw new RiotApiError({
            kind: 'network',
            endpoint,
            detail: error instanceof Error ? error.message : 'error de red',
            cause: error,
          });
        }
        const delay = this.exponentialDelay(attempt);
        logger.warn('Error de red con Riot; reintentando', { endpoint, attempt: attempt + 1, delayMs: delay });
        await this.sleep(delay);
        continue;
      }

      if (response.ok) {
        if (response.status === 204) return undefined as T;
        try {
          return (await response.json()) as T;
        } catch (error) {
          throw new RiotApiError({
            kind: 'invalid_response',
            endpoint,
            status: response.status,
            detail: 'la respuesta no es JSON válido',
            cause: error,
          });
        }
      }

      const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'), this.now());
      const detail = await this.readErrorDetail(response);
      const retryable = response.status === 429 || response.status >= 500;

      if (!retryable || attempt >= this.maxRetries) {
        throw new RiotApiError({
          kind: 'http',
          endpoint,
          status: response.status,
          retryAfterSeconds,
          detail,
        });
      }

      const retryAfterMs = retryAfterSeconds === null ? 0 : retryAfterSeconds * 1_000;
      const delay = Math.max(retryAfterMs, this.exponentialDelay(attempt));
      logger.warn('Riot limitó o falló la petición; reintentando', {
        endpoint,
        status: response.status,
        retryAfterSeconds,
        attempt: attempt + 1,
        maxRetries: this.maxRetries,
        delayMs: delay,
      });
      await this.sleep(delay);
    }

    throw new RiotApiError({ kind: 'http', endpoint, detail: 'se agotaron los reintentos' });
  }

  private exponentialDelay(attempt: number): number {
    const base = this.retryBaseDelayMs * 2 ** attempt;
    const jitter = Math.floor(this.random() * 250);
    return base + jitter;
  }

  private async readErrorDetail(response: Response): Promise<string> {
    let text = '';
    try {
      text = await response.text();
    } catch {
      return response.statusText;
    }

    try {
      const body = JSON.parse(text) as { status?: { message?: string } };
      const mensaje = body.status?.message;
      if (typeof mensaje === 'string' && mensaje.length > 0) return truncate(mensaje, 300);
    } catch {
      // La respuesta de error no era JSON; se usa el texto plano.
    }
    return truncate(text.replace(/\s+/g, ' ').trim() || response.statusText, 300);
  }
}
