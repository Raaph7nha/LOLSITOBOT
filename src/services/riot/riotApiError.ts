export type RiotErrorKind = 'http' | 'network' | 'invalid_response';

export interface RiotApiErrorOptions {
  kind: RiotErrorKind;
  endpoint: string;
  status?: number | null;
  retryAfterSeconds?: number | null;
  detail?: string;
  /** Código interno del proveedor (p. ej. HenrikDev `code: 43`). */
  code?: number | null;
  cause?: unknown;
}

export class RiotApiError extends Error {
  readonly kind: RiotErrorKind;
  readonly endpoint: string;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;
  readonly detail: string | null;
  /** Código interno del proveedor; null si la respuesta no lo traía. */
  readonly code: number | null;

  constructor(options: RiotApiErrorOptions) {
    const parteEstado = options.status ? ` ${options.status}` : '';
    super(`Riot API ${options.kind}${parteEstado}: ${options.detail ?? options.endpoint}`, {
      cause: options.cause,
    });
    this.name = 'RiotApiError';
    this.kind = options.kind;
    this.endpoint = options.endpoint;
    this.status = options.status ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.detail = options.detail ?? null;
    this.code = options.code ?? null;
  }
}

/**
 * ¿El error es el 400 NO reintentable de HenrikDev `Invalid UUID/PUUID`
 * (código interno `43`)? Reintentar con el mismo identificador jamás tiene
 * éxito: el llamador debe OMITIR la consulta por PUUID y caer al fallback
 * name+TAG (sin WARN repetitivo en cada ciclo del worker).
 */
export function esErrorUuidInvalido(error: unknown): error is RiotApiError {
  if (!(error instanceof RiotApiError)) return false;
  if (error.status !== 400) return false;
  return error.code === 43 || /invalid uuid\/puuid/i.test(error.detail ?? '');
}
