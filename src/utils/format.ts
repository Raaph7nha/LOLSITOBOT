import { QUEUE_LABELS } from '../config/constants.js';

export function formatNumber(value: number): string {
  return Math.round(value).toLocaleString('es-ES');
}

export function formatPercent(rate: number, digits = 1): string {
  if (!Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(digits).replace('.', ',')}%`;
}

export function formatDecimal(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(digits).replace('.', ',');
}

export function formatDuration(totalSeconds: number): string {
  const total = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function winRate(wins: number, losses: number): number | null {
  const total = wins + losses;
  return total > 0 ? wins / total : null;
}

export function formatWinRate(wins: number, losses: number): string {
  const rate = winRate(wins, losses);
  return rate === null ? '—' : formatPercent(rate);
}

export function calculateKda(kills: number, assists: number, deaths: number): number {
  return (kills + assists) / Math.max(1, deaths);
}

export function calculateCsPerMinute(cs: number, durationSeconds: number): number {
  return durationSeconds > 0 ? cs / (durationSeconds / 60) : 0;
}

export function queueLabel(queueId: number | undefined | null, fallback?: string): string {
  if (queueId !== undefined && queueId !== null) {
    const known = QUEUE_LABELS[queueId];
    if (known) return known;
  }
  return fallback ?? (queueId !== undefined && queueId !== null ? `Cola ${queueId}` : 'Partida personalizada');
}

export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}
