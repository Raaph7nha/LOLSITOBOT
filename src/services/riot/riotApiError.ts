export type RiotErrorKind = 'http' | 'network' | 'invalid_response';

export interface RiotApiErrorOptions {
  kind: RiotErrorKind;
  endpoint: string;
  status?: number | null;
  retryAfterSeconds?: number | null;
  detail?: string;
  cause?: unknown;
}

export class RiotApiError extends Error {
  readonly kind: RiotErrorKind;
  readonly endpoint: string;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;
  readonly detail: string | null;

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
  }
}
