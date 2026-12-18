import type { StreakInfo } from '../types/app.js';
import { calculateKda, formatDecimal, formatDuration, formatPercent } from './format.js';
import { pickRandom } from './text.js';

export interface FlameStats {
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  damageToChampions: number;
  teamDamage: number;
  teamKills: number;
  durationSeconds: number;
  role: string | null;
}

export type FlameCategory =
  | 'hard_carry'
  | 'carried'
  | 'low_damage_carry'
  | 'int_feast'
  | 'star'
  | 'unlucky_good'
  | 'solid_win'
  | 'rough_loss'
  | 'fast_loss'
  | 'average_loss';

export interface FlameMessage {
  category: FlameCategory;
  title: string;
  text: string;
  kda: number;
  damageShare: number;
  killParticipation: number;
}

interface FlameDetails {
  kills: number;
  deaths: number;
  assists: number;
  kda: string;
  damageShare: string;
  killParticipation: string;
  duration: string;
}

type FlameTemplate = (details: FlameDetails) => string;
type FlameTemplates = readonly [FlameTemplate, ...FlameTemplate[]];

interface FlameDefinition {
  title: string;
  templates: FlameTemplates;
}

const FLAME_LIBRARY: Record<FlameCategory, FlameDefinition> = {
  hard_carry: {
    title: 'Modo 1v9 activado',
    templates: [
      (d) =>
        `Con ${d.damageShare} del daño de tu equipo y KDA ${d.kda}, esto no fue una partida: fue una sesión de coaching involuntario para los otros cuatro.`,
      (d) =>
        `${d.kills} bajas, ${d.assists} asistencias y ${d.damageShare} del daño total. Literalmente cargaste una mochila con cuatro piedras.`,
    ],
  },
  carried: {
    title: 'Victoria por cortesía del equipo',
    templates: [
      (d) =>
        `Ganaste con KDA ${d.kda} y ${d.deaths} muertes. El resto del equipo puso el daño; tú pusiste la presencia decorativa.`,
      (d) =>
        `Resultado: victoria. Mérito: ajeno. Con ${d.deaths} muertes y KDA ${d.kda}, tu mayor aporte fue no cerrar el juego.`,
      (d) =>
        `El equipo ganó y tú estabas ahí. KDA ${d.kda}, ${d.deaths} muertes: una victoria por cortesía, cóbrenla en cuotas.`,
    ],
  },
  low_damage_carry: {
    title: 'Carry de utilidad (para el rival)',
    templates: [
      (d) =>
        `Siendo carry hiciste solo ${d.damageShare} del daño de tu equipo. Los súbditos te tienen más miedo que los enemigos.`,
      (d) =>
        `${d.damageShare} del daño con un rol de carry. Quizá tu verdadera vocación sea la de sujetabolas de lujo.`,
      (d) =>
        `Con ${d.damageShare} del daño siendo carry, el team fight los vio a los dos reírse: tú y la minimap.`,
      (d) =>
        `${d.damageShare} de daño. Guardaste el firepower para la pantalla de carga, ¿no?`,
    ],
  },
  int_feast: {
    title: 'Alimentador profesional en prácticas',
    templates: [
      (d) =>
        `${d.deaths} muertes en ${d.duration}. Ni el puente de ARAM tiene tanto tráfico. Toma aire y deja de regalar oro.`,
      (d) =>
        `KDA ${d.kda} con ${d.deaths} muertes: el enemigo ya te manda tarjeta de agradecimiento por su temporada.`,
      (d) =>
        `${d.deaths} muertes con ${d.kills} bajas. Regalaste oro, pazes y la partida entera.`,
      (d) =>
        `${d.kills}/${d.deaths}/${d.assists}: tu KDA es un ataque directo a la salud mental de tu equipo.`,
      (d) =>
        `${d.deaths} muertes en ${d.duration} minutos. El feed ya tiene su propio canal de Telegram.`,
    ],
  },
  star: {
    title: 'Actuación de figura',
    templates: [
      (d) =>
        `KDA ${d.kda} y ${d.damageShare} del daño del equipo. Bien jugado; incluso el chat rival pidió revisar tu teclado.`,
      (d) =>
        `${d.kills}/${d.deaths}/${d.assists} y ${d.damageShare} del daño. Hoy se puede decir en voz alta que cargaste.`,
    ],
  },
  unlucky_good: {
    title: 'Naufragio con honores',
    templates: [
      (d) =>
        `KDA ${d.kda} y ${d.damageShare} del daño en una derrota. Jugaste bien; el resto fue un documental sobre cómo no cerrar partidas.`,
      (d) =>
        `Buen KDA (${d.kda}) para semejante derrota. No es tu culpa, pero alguien tiene que pagar el psicólogo.`,
    ],
  },
  solid_win: {
    title: 'Victoria sin alardes',
    templates: [
      (d) =>
        `KDA ${d.kda} y ${d.damageShare} del daño. Cumpliste; ni héroe ni lastre. Un día gris para el flameador.`,
      (d) => `Ganaste con KDA ${d.kda}. Correcto, funcional y tan emocionante como un tutorial.`,
    ],
  },
  rough_loss: {
    title: 'Día complicado en la Grieta',
    templates: [
      (d) =>
        `KDA ${d.kda} con ${d.deaths} muertes. No fue tu mejor partida, pero mira el lado bueno: mañana difícilmente sea peor.`,
    ],
  },
  fast_loss: {
    title: 'Derrota exprés',
    templates: [
      (d) =>
        `Derrota en ${d.duration}. Ni el café alcanzó a enfriarse. ¿Fue rendición o un malentendido de la Grieta?`,
      (d) => `${d.duration} y ya perdiste. A este ritmo, ni siquiera dieron tiempo de wardear.`,
      (d) =>
        `Rendirse a los ${d.duration} minutos: el speedrun de la tilta, nivel Dios.`,
      (d) =>
        `Partida de ${d.duration}. Corta, intensa y con el mismo final de siempre.`,
    ],
  },
  average_loss: {
    title: 'Derrota de manual',
    templates: [
      (d) =>
        `KDA ${d.kda}, ${d.damageShare} del daño y derrota. Una partida para olvidar; el MMR también quisiera hacerlo.`,
      (d) =>
        `${d.kills}/${d.deaths}/${d.assists} y derrota. Ni fuiste el problema ni la solución: fuiste el fondo del paisaje.`,
    ],
  },
};

function isCarryRole(role: string | null): boolean {
  return role === 'MIDDLE' || role === 'BOTTOM' || role === 'ADC';
}

export function classifyPerformance(stats: FlameStats): FlameCategory {
  const kda = calculateKda(stats.kills, stats.assists, stats.deaths);
  const damageShare = stats.teamDamage > 0 ? stats.damageToChampions / stats.teamDamage : 0;
  const killParticipation = stats.teamKills > 0 ? (stats.kills + stats.assists) / stats.teamKills : 0;
  const carry = isCarryRole(stats.role);

  if (stats.win) {
    if (kda >= 4 && damageShare >= 0.3 && killParticipation >= 0.55 && stats.deaths <= 4) {
      return 'hard_carry';
    }
    if (stats.deaths >= 8 || kda < 1.25) return 'carried';
    if (carry && stats.durationSeconds >= 900 && damageShare < 0.15) return 'low_damage_carry';
    if (kda >= 4 && damageShare >= 0.22) return 'star';
    return 'solid_win';
  }

  if (stats.deaths >= 8) return 'int_feast';
  if (carry && stats.durationSeconds >= 900 && damageShare < 0.15) return 'low_damage_carry';
  if (stats.durationSeconds < 1200) return 'fast_loss'; // derrota en menos de 20 min
  if (kda >= 3) return 'unlucky_good';
  if (stats.deaths >= 6 && kda < 1) return 'rough_loss';
  return 'average_loss';
}

export function getFlameMessage(stats: FlameStats, seed = 0): FlameMessage {
  const category = classifyPerformance(stats);
  const definition = FLAME_LIBRARY[category];
  const kda = calculateKda(stats.kills, stats.assists, stats.deaths);
  const damageShare = stats.teamDamage > 0 ? stats.damageToChampions / stats.teamDamage : 0;
  const killParticipation = stats.teamKills > 0 ? (stats.kills + stats.assists) / stats.teamKills : 0;

  const details: FlameDetails = {
    kills: stats.kills,
    deaths: stats.deaths,
    assists: stats.assists,
    kda: formatDecimal(kda),
    damageShare: formatPercent(damageShare),
    killParticipation: formatPercent(killParticipation),
    duration: formatDuration(stats.durationSeconds),
  };

  // Selección aleatoria para que la frase no se repita siempre la misma.
  const index = Math.floor(Math.random() * definition.templates.length);
  const template = definition.templates[index] ?? definition.templates[0];
  void seed; // el seed queda como parámetro de compatibilidad; usamos azar.

  return {
    category,
    title: definition.title,
    text: template(details),
    kda,
    damageShare,
    killParticipation,
  };
}

export interface StreakAlert {
  kind: 'win' | 'loss';
  title: string;
  text: string;
}

type StreakLine = (count: number) => string;

const LOSS_STREAK_LINES: readonly StreakLine[] = [
  (n) => `🔥 Racha de ${n} derrotas seguidas: ¿ya probaste desinstalar o seguimos regalando LP?`,
  (n) => `💀 ${n} derrotas al hilo: Riot te agradece tu donación voluntaria de puntos.`,
  (n) => `🔥 ${n} derrotas seguidas. El tilt ya no es una emoción, es un estilo de vida.`,
  (n) => `💀 ${n} al hilo. Mañana será peor… o igual, seamos realistas.`,
];

const LOSS_STREAK_LINES_EXTREME: readonly StreakLine[] = [
  (n) => `🚨 ${n}+ derrotas seguidas: por salud mental, apaga el PC y sal a tocar pasto.`,
  (n) => `🚨 ${n} derrotas al hilo a este punto ya es un hobby. ¿Probaste otro pasatiempo?`,
  (n) => `🚨 ${n}+ seguidas. La Grieta ya no te quiere; regálale un descanso.`,
];

const WIN_STREAK_LINES: readonly StreakLine[] = [
  (n) =>
    `🚀 ${n} victorias seguidas: disfruta el momento antes de que el matchmaking te mande 4 trolls.`,
  (n) => `🚀 ${n} al hilo. Estás en llamas; no es momento de probar campeones nuevos.`,
  (n) => `🚀 ${n} victorias seguidas. El MMR sube, pero no te acostumbres a creer que fuiste tú.`,
];

const WIN_STREAK_LINES_EXTREME: readonly StreakLine[] = [
  (n) =>
    `${n} victorias consecutivas. Modo imparable: el servidor rival ya está revisando si es legal.`,
  (n) => `🚀 ${n} al hilo. Cuidado: el éxito tiene fecha de vencimiento.`,
];

export function getStreakAlert(streak: StreakInfo | null | undefined): StreakAlert | null {
  if (!streak || streak.count < 3) return null;
  const count = streak.count;

  if (streak.kind === 'loss') {
    const lines = count >= 5 ? LOSS_STREAK_LINES_EXTREME : LOSS_STREAK_LINES;
    return { kind: 'loss', title: 'Modo tilt activado', text: pickRandom(lines)(count) };
  }

  const lines = count >= 5 ? WIN_STREAK_LINES_EXTREME : WIN_STREAK_LINES;
  return { kind: 'win', title: 'Racha en llamas', text: pickRandom(lines)(count) };
}

export interface ScapegoatStats {
  deaths: number;
  kills: number;
  assists: number;
  kda: number;
  damageShare: number;
  win: boolean;
}

/** Frase sarcástica corta para el «culpable / ancla» del grupo. */
export function getScapegoatLine(stats: ScapegoatStats): string {
  const lines: readonly ((s: ScapegoatStats) => string)[] = [
    (s) => `${s.deaths} muertes. El cementario de la Grieta ya tiene vivienda confirmada.`,
    (s) =>
      `KDA ${formatDecimal(s.kda)} con ${formatPercent(s.damageShare)} del daño: presencia decorativa con DLC.`,
    (s) =>
      `Con ${s.deaths} muertes lograste que cada team fight pareciera 4vs5. Karma.`,
    (s) =>
      `${s.deaths} muertes y ${formatPercent(s.damageShare)} de daño. ${s.win ? 'Ganaron a pesar tuyo.' : 'Perdieron contigo; qué coincidencia.'}`,
  ];
  return pickRandom(lines)(stats);
}
