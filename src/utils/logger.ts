export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

let nivelMinimo: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
  nivelMinimo = level;
}

function serializeMeta(meta: Record<string, unknown>): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(meta, (_key, value: unknown) => {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: value.message,
        stack: value.stack?.split('\n').slice(0, 5).join('\n'),
      };
    }
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    return value;
  });
}

function escribir(nivel: LogLevel, mensaje: string, meta?: Record<string, unknown>): void {
  if (LEVEL_PRIORITY[nivel] < LEVEL_PRIORITY[nivelMinimo]) return;
  const suffix = meta && Object.keys(meta).length > 0 ? ` ${serializeMeta(meta)}` : '';
  const line = `${new Date().toISOString()} ${nivel.toUpperCase().padEnd(5)} ${mensaje}${suffix}`;
  if (nivel === 'error') console.error(line);
  else if (nivel === 'warn') console.warn(line);
  else console.log(line);
}

export const logger = {
  debug: (mensaje: string, meta?: Record<string, unknown>) => escribir('debug', mensaje, meta),
  info: (mensaje: string, meta?: Record<string, unknown>) => escribir('info', mensaje, meta),
  warn: (mensaje: string, meta?: Record<string, unknown>) => escribir('warn', mensaje, meta),
  error: (mensaje: string, meta?: Record<string, unknown>) => escribir('error', mensaje, meta),
};
