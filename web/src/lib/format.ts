/** Etiquetas y formatos compartidos por las vistas del portal. */

const TRIGGER_META: Record<string, { label: string; emoji: string }> = {
  carry_mvp: { label: 'Carry destacado', emoji: '🏆' },
  rough_game: { label: 'Partida para el recuerdo', emoji: '💀' },
  lose_streak: { label: 'Racha de derrotas', emoji: '📉' },
  late_night: { label: 'Madrugada en la Grieta', emoji: '🌙' },
  solo_grind: { label: 'SoloQ sin rescate', emoji: '🎮' },
  partida_reciente: { label: 'Última partida', emoji: '🎯' },
};

/** Etiqueta legible de un trigger de roast (mismo catálogo que el backend). */
export function triggerMeta(triggerType: string): { label: string; emoji: string } {
  return TRIGGER_META[triggerType] ?? { label: triggerType, emoji: '✨' };
}

const TIER_LABELS_ES: Record<string, string> = {
  IRON: 'Hierro',
  BRONZE: 'Bronce',
  SILVER: 'Plata',
  GOLD: 'Oro',
  PLATINUM: 'Platino',
  EMERALD: 'Esmeralda',
  DIAMOND: 'Diamante',
  MASTER: 'Maestro',
  GRANDMASTER: 'Gran Maestro',
  CHALLENGER: 'Retador',
  UNRANKED: 'Sin clasificar',
};

/** Nombre del tier en español (mismo mapa que `TIER_LABELS_ES` del backend). */
export function tierLabel(tier: string | null | undefined): string {
  if (!tier) return 'Sin clasificar';
  const upper = tier.toUpperCase();
  return TIER_LABELS_ES[upper] ?? upper.charAt(0) + upper.slice(1).toLowerCase();
}

/** Color de texto por tier (paleta de las bordered cards del cliente de LoL). */
export function tierTextClass(tier: string | null | undefined): string {
  switch ((tier ?? '').toUpperCase()) {
    case 'IRON':
      return 'text-slate-400';
    case 'BRONZE':
      return 'text-amber-600';
    case 'SILVER':
      return 'text-slate-300';
    case 'GOLD':
      return 'text-yellow-400';
    case 'PLATINUM':
      return 'text-teal-300';
    case 'EMERALD':
      return 'text-green-400';
    case 'DIAMOND':
      return 'text-sky-300';
    case 'MASTER':
      return 'text-purple-400';
    case 'GRANDMASTER':
      return 'text-red-400';
    case 'CHALLENGER':
      return 'text-cyan-300';
    default:
      return 'text-parchment-dim';
  }
}

/** Fecha legible (America/Bogota) para timestamps del muro y el roster. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('es-CO', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

/**
 * Avatar embed determinista de Discord a partir del snowflake (mismo criterio
 * que `discordAvatarUrl` del backend para usuarios sin avatar personalizado).
 */
export function discordDefaultAvatar(discordId: string): string {
  try {
    const index = Number((BigInt(discordId) >> 22n) % 6n);
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
  } catch {
    return 'https://cdn.discordapp.com/embed/avatars/0.png';
  }
}

/** Separa `Nombre#TAG` en sus partes para mostrarlas con jerarquía. */
export function splitRiotId(riotId: string): { name: string; tag: string } {
  const index = riotId.lastIndexOf('#');
  if (index <= 0) return { name: riotId, tag: '' };
  return { name: riotId.slice(0, index), tag: riotId.slice(index + 1) };
}

/**
 * Limpieza visual de menciones crudas de Discord (`<@123>` / `<@!123>`) en los
 * textos del muro y del leaderboard: la mención del propio autor se resuelve
 * como `@nombre` y cualquier otra como `@usuario`. Nunca lanza.
 */
export function sanitizeMentions(
  text: string | null | undefined,
  self?: { discordId: string; displayName: string } | null,
): string | null {
  if (text == null) return null;
  return text.replace(/<@!?\d+>/g, (mention) => {
    const id = mention.replace(/<@!?|>/g, '');
    if (self && id === self.discordId) return `@${self.displayName}`;
    return '@usuario';
  });
}