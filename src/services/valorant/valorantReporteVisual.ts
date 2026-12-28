import { VALORANT_COLORS } from '../../config/constants.js';

/**
 * Ayudas visuales y de métricas PURAS del embed de reporte de VALORANT en
 * `#reportes-valorant` (sin dependencias de Discord ni de red, para poder
 * probarlas):
 *
 * - Color lateral dinámico: verde victoria, rojo derrota, ámbar empate.
 * - Ratio K/D/A con dos decimales.
 * - Línea breve de crónica/comentario contextual de la partida (determinista,
 *   similar a la tarjeta de LoL: resultado + marcador + ACS por ronda + KDA,
 *   con destaque de MVP cuando la califica).
 * - Stats extra del embed: solo se muestran cuando HenrikDev las envía
 *   (`Primeras sangres`, `Plantadas / Desactivadas`).
 */

/** Resultado de la partida para el color lateral del embed. */
export interface ResultadoPartidaInput {
  /** Victoria real (el empate NO cuenta como victoria). */
  won: boolean;
  /** Empate (rondas empatadas): tiene prioridad sobre victoria/derrota. */
  draw?: boolean | null;
}

/**
 * Color lateral dinámico del embed: verde (`win`) para victoria, rojo (`loss`)
 * para derrota y ámbar (`draw`) para empate. El empate tiene prioridad (una
 * partida empatada nunca se colorea de victoria).
 */
export function colorEmbedResultado(input: ResultadoPartidaInput): number {
  if (input.draw === true) return VALORANT_COLORS.draw;
  return input.won ? VALORANT_COLORS.win : VALORANT_COLORS.loss;
}

/**
 * Ratio K/D/A con dos decimales; con 0 muertes se muestra el número de kills
 * a secas (evita la división por cero y el `Infinity`).
 */
export function formatearKdaValorant(kills: number, deaths: number): string {
  return deaths === 0 ? String(kills) : (kills / deaths).toFixed(2);
}

/** Datos de la partida para la línea de crónica contextual del embed. */
export interface LineaCronicaValorantInput {
  won: boolean;
  draw: boolean;
  /** Agente jugado (nombre en inglés de HenrikDev). */
  agent: string;
  /** Mapa de la partida (nombre visible). */
  map: string;
  roundsWon: number;
  roundsLost: number;
  /** ACS real por ronda (ya corregido: `stats.score / rondas`). */
  acs: number;
  kills: number;
  deaths: number;
  assists: number;
  /** Match MVP (score de combate más alto de la partida). */
  esMvp: boolean;
}

/**
 * Línea breve de crónica/comentario contextual (en español, determinista):
 * resume resultado, marcador, ACS por ronda y KDA, y destaca el MVP cuando
 * califica. Los datos exactos (mapa, modo, daño) viajan también en los campos
 * del embed; esta línea le da a cada reporte el aire de crónica de LoL sin
 * gastar una llamada de IA por partida.
 */
export function lineaCronicaValorant(input: LineaCronicaValorantInput): string {
  const kda = formatearKdaValorant(input.kills, input.deaths);
  const marcador = `${input.roundsWon} - ${input.roundsLost}`;

  if (input.draw) {
    return (
      `⚪ **Empate ronda a ronda en ${input.map}** — ${input.agent} firma ${marcador} ` +
      `con ${input.acs} de ACS por ronda y ${kda} de KDA.`
    );
  }
  if (input.won) {
    const mvp = input.esMvp ? ' 🌟 ¡Match MVP!' : '';
    return (
      `🏆 **Victoria en ${input.map}** — ${input.agent} cierra ${marcador}${mvp} con ` +
      `${input.acs} de ACS por ronda y ${kda} de KDA.`
    );
  }
  return (
    `💪 **Derrota en ${input.map}** — ${input.agent} deja ${marcador} con ${input.kills} ` +
    `bajas y ${input.acs} de ACS por ronda; la próxima es nuestra.`
  );
}

/** Stats extra opcionales del embed (solo cuando HenrikDev las envía). */
export interface CamposExtrasValorantInput {
  /** Primeras sangres del jugador; null/undefined = HenrikDev no las envió. */
  primerasSangres?: number | null;
  /** Spike plantadas; null/undefined = no enviadas. */
  plantadas?: number | null;
  /** Spike desactivadas; null/undefined = no enviadas. */
  desactivadas?: number | null;
}

/** Campo de embed listo para `addFields` (nombre, valor e inline). */
export interface CampoEmbedValorant {
  name: string;
  value: string;
  inline: boolean;
}

/**
 * Campos de stats extra del embed: `🩸 Primeras sangres` y
 * `💣 Plantadas / Desactivadas` SOLO cuando HenrikDev envía los datos
 * (número finito ≥ 0). Si la API no los trae, no se añade ningún campo (el
 * embed queda limpio, sin ceros inventados).
 */
export function camposExtrasValorant(
  input: CamposExtrasValorantInput,
): CampoEmbedValorant[] {
  const campos: CampoEmbedValorant[] = [];
  const esNumero = (valor: number | null | undefined): valor is number =>
    typeof valor === 'number' && Number.isFinite(valor) && valor >= 0;

  if (esNumero(input.primerasSangres)) {
    campos.push({
      name: '🩸 Primeras sangres',
      value: String(input.primerasSangres),
      inline: true,
    });
  }

  if (esNumero(input.plantadas) || esNumero(input.desactivadas)) {
    const plantadas = esNumero(input.plantadas) ? String(input.plantadas) : '—';
    const desactivadas = esNumero(input.desactivadas)
      ? String(input.desactivadas)
      : '—';
    campos.push({
      name: '💣 Plantadas / Desactivadas',
      value: `${plantadas} / ${desactivadas}`,
      inline: true,
    });
  }

  return campos;
}