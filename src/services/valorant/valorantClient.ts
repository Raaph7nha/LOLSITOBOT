import { logger } from '../../utils/logger.js';
import { RiotApiError } from '../riot/riotApiError.js';

/**
 * Base oficial de la API de HenrikDev (Valorant). La región/affinity (`latam`)
 * viaja en la ruta de cada endpoint, NO en el host: una sola base para todos.
 */
const HENRIKDEV_BASE_URL = 'https://api.henrikdev.xyz';

/**
 * Capa gratuita de HenrikDev: 30 peticiones/minuto → una petición cada 2
 * segundos. `ValorantClient` espaciúa las peticiones con este intervalo por
 * defecto (no usa el intervalo de 60 ms del cliente de Riot/LoL).
 */
const HENRIK_MIN_INTERVAL_MS = 2_000;

/**
 * Pausa mínima cuando HenrikDev responde 429 SIN header `Retry-After`: la
 * ventana de rate limit de la capa gratuita es de 1 minuto, así que se espera
 * ≥60 s antes de reintentar (evita martillar la API y más 429).
 */
const HENRIK_429_MIN_PAUSE_MS = 60_000;

/** Opciones del cliente de Valorant API**. */
export interface ValorantClientOptions {
  /** API key de HenrikDev (header `Authorization`); vacía = capa gratuita sin key. */
  apiKey: string;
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

/** Cliente HTTP para la API de Valorant (parte de Riot Games)**.
 *
 * - Serializa las peticiones para no exceder el límite de rate.
 * - Respeta `Retry-After` en 429/5xx y aplica backoff exponencial con jitter.
 * - Los 4xx no recuperables (400/401/403/404) fallan de inmediato.
 */
/**
 * Cliente HTTP para la API oficial de HenrikDev (`https://api.henrikdev.xyz`),
 * la fuente de los datos de VALORANT de LOLSITO.
 *
 * - Autenticación con header `Authorization: ${HENRIK_API_KEY}` (sin
 *   `RIOT_API_KEY` ni rutas `/lol/match/v5/...`: el tráfico de Valorant ya no
 *   consume el rate limit de LoL).
 * - Serializa las peticiones espaciándolas ≥2 s (capa gratuita: 30 req/min).
 * - Respeta `Retry-After` en 429/5xx y aplica backoff exponencial con jitter;
 *   el log de rate limit es `"Valorant limitó o falló la petición; reintentando"`.
 * - Los 4xx no recuperables (400/401/403/404) fallan de inmediato.
 */
export class ValorantClient {
  private readonly baseUrl: string;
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

  constructor(options: ValorantClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = HENRIKDEV_BASE_URL;
    this.minRequestIntervalMs = options.minRequestIntervalMs ?? HENRIK_MIN_INTERVAL_MS;
    this.maxRetries = options.maxRetries ?? 4;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
  }

  async request<T>(path: string): Promise<T> {
    return this.enqueue(() => this.executeWithRetry<T>(`${this.baseUrl}${path}`, path));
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
            // HenrikDev autentica con `Authorization` (sin prefijo). Si falta
            // la key se omite el header (capa gratuita limitada); el poller de
            // Valorant se desactiva en index.ts cuando no hay HENRIK_API_KEY.
            ...(this.apiKey ? { Authorization: this.apiKey } : {}),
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
        logger.warn('Error de red con API de Valorant; reintentando', { endpoint, attempt: attempt + 1, delayMs: delay });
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

      const retryAfterSeconds = this.parseRetryAfter(response.headers.get('retry-after'));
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

      // 429 sin `Retry-After` → pausa mínima de 60 s (ventana de 1 minuto de
      // la capa gratuita); el resto de errores usa solo el backoff exponencial.
      const retryAfterMs =
        retryAfterSeconds === null
          ? response.status === 429
            ? HENRIK_429_MIN_PAUSE_MS
            : 0
          : retryAfterSeconds * 1_000;
      const delay = Math.max(retryAfterMs, this.exponentialDelay(attempt));
      logger.warn('Valorant limitó o falló la petición; reintentando', {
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

  private parseRetryAfter(value: string | null): number | null {
    if (!value) return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds);
    const dateMs = Date.parse(value);
    if (Number.isFinite(dateMs)) return Math.max(0, (dateMs - this.now()) / 1_000);
    return null;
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
      if (typeof mensaje === 'string' && mensaje.length > 0) return mensaje.slice(0, 300);
    } catch {
      // La respuesta de error no era JSON; se usa el texto plano.
    }
    return text.replace(/\s+/g, ' ').trim() || response.statusText;
  }
}
