/**
 * Utilidades de hora para el scheduler y los avisos. Toda la agenda del bot
 * (jobs semanales, recordatorios de Clash, reportes) se expresa en hora de
 * Colombia (`America/Bogota`, UTC-5 fijo, sin horario de verano).
 */

export const BOGOTA_TZ = 'America/Bogota';

/** Offset fijo de Colombia (sin DST) para interpretar entradas "local" sin zona. */
const BOGOTA_UTC_OFFSET = '-05:00';

export interface BogotaParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = domingo … 6 = sábado. */
  dayOfWeek: number;
}

const WEEKDAY_CODES: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Descompone un Date en sus partes de calendario en America/Bogota. */
export function bogotaParts(date: Date): BogotaParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: BOGOTA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'short',
  }).formatToParts(date);

  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const hour = Number(get('hour'));
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: hour === 24 ? 0 : hour,
    minute: Number(get('minute')),
    second: Number(get('second')),
    dayOfWeek: WEEKDAY_CODES[get('weekday')] ?? 0,
  };
}

/** Epoch (ms) del inicio del día actual en America/Bogota. */
export function bogotaDayStartMs(date: Date): number {
  const p = bogotaParts(date);
  return Date.parse(
    `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T00:00:00${BOGOTA_UTC_OFFSET}`,
  );
}

/**
 * Interpreta una entrada de fecha/hora como hora de Colombia:
 * - `AAAA-MM-DD HH:MM` (o con `T`), opcionalmente con segundos.
 * - ISO completo con zona (`Z` u offset) se respeta tal cual.
 * Devuelve epoch ms o null si no es parseable.
 */
export function parseBogotaDateTime(input: string): number | null {
  const text = input.trim();
  if (!text) return null;

  const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (naive) {
    const [, year, month, day, hour, minute, second] = naive;
    const ms = Date.parse(
      `${year}-${month}-${day}T${hour}:${minute}:${second ?? '00'}${BOGOTA_UTC_OFFSET}`,
    );
    return Number.isNaN(ms) ? null : ms;
  }

  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

/** Formatea epoch ms como `DD/MM/YYYY HH:MM` en America/Bogota. */
export function formatBogotaDateTime(ms: number): string {
  const p = bogotaParts(new Date(ms));
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(p.day)}/${pad(p.month)}/${p.year} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** Nombre del día de la semana en español (0 = domingo). */
export function weekdayNameEs(dayOfWeek: number): string {
  return ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][dayOfWeek] ?? '?';
}