import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { LinkedUser, RankChange } from '../types/app.js';
import type { RankSnapshot } from '../types/riot.js';
import { formatRank, formatRankLabel, tierLabel } from '../utils/rank.js';
import { pickRandom } from '../utils/text.js';

export interface RankChangeEmbedParams {
  /**
   * Usuario del cambio de rango: cuenta Principal o Secundaria (misma forma
   * mínima; el embed solo usa `discordId`, `gameName` y `tagLine`).
   */
  user: Pick<LinkedUser, 'discordId' | 'gameName' | 'tagLine'>;
  queueLabel: string;
  before: RankSnapshot;
  after: RankSnapshot;
  change: RankChange;
}

interface RankLineContext {
  mention: string;
  beforeText: string;
  afterText: string;
  beforeTier: string;
  afterTier: string;
  lpDelta: number;
}

type RankLine = (ctx: RankLineContext) => string;

/** Frases rotativas para el descenso de división (mismo tier, peor división). */
const DIVISION_DEMOTION_LINES: readonly RankLine[] = [
  (c) =>
    `De ${c.beforeText} a ${c.afterText}: tranquilo, desde ahí abajo solo queda subir... o seguir bajando.`,
  (c) =>
    `Descenso de división. El espejo ya no refleja a un carry; refleja tu verdadero MMR. ${c.afterText} te queda mejor.`,
  (c) =>
    `${c.afterText}. Anota la fecha: el día en que dejaste de culpar al jungle por todo.`,
  (c) =>
    `Perdiste una división. No pasa nada, Oro/siervo también estuvo un día en Plata. ${c.beforeText} → ${c.afterText}.`,
];

/** Frases ácidas para la caída de liga completa (con mención al usuario). */
const TIER_DROP_LINES: readonly RankLine[] = [
  (c) =>
    `${c.mention} Bienvenido de vuelta a ${c.afterTier}. Tu estadía en ${c.beforeTier} fue tan breve como tus ganas de wardear.`,
  (c) =>
    `${c.mention} De ${c.beforeText} a ${c.afterText}: el matchmaking te devolvió a casa. Haz las maletas.`,
  (c) =>
    `${c.mention} ${c.afterTier} te extrañaba. Aunque dudo que regreses pronto a ${c.beforeTier}.`,
  (c) =>
    `${c.mention} Caída de liga completada: de ${c.beforeTier} a ${c.afterTier}. El Oráculo ya no te ve venir.`,
];

/** Frases para pérdida fuerte de LP sin cambio de división. */
const LP_LOSS_LINES: readonly RankLine[] = [
  (c) =>
    `Perdiste **${Math.abs(c.lpDelta)} LP** en la misma división. El GPS de tu Elo marcó retroceso.`,
  (c) =>
    `**-${Math.abs(c.lpDelta)} LP.** No fue la división lo que bajó, fue el alma.`,
  (c) =>
    `Bajar ${Math.abs(c.lpDelta)} LP sin cambiar de división: al menos fuiste consistente bajando.`,
  (c) =>
    `${Math.abs(c.lpDelta)} LP por el sumidero. La divisionaria se quedó igual, tú no.`,
];

/** Construye el embed de cambio de rango con sarcasmo adaptado al tipo de caída. */
export function buildRankChangeEmbed(params: RankChangeEmbedParams): EmbedBuilder {
  const { user, queueLabel, before, after, change } = params;
  const beforeText = formatRank(before);
  const afterText = formatRank(after);
  const lpDelta = after.leaguePoints - before.leaguePoints;

  const ctx: RankLineContext = {
    mention: `<@${user.discordId}>`,
    beforeText,
    afterText,
    beforeTier: before.tier ? tierLabel(before.tier) : 'Sin rango',
    afterTier: after.tier ? formatRankLabel(after) : 'Sin rango',
    lpDelta,
  };

  let title: string;
  let description: string;
  let color: number;

  switch (change.kind) {
    case 'promoted':
      title = '📈 ¡Ascenso!';
      color = COLORS.win;
      description = `De **${beforeText}** a **${afterText}**. Subiste: ve a presumir al chat antes de que el matchmaking te devuelva a la realidad.`;
      break;
    case 'demoted_division':
      title = '📉 ¡Descenso de división!';
      color = COLORS.loss;
      description = pickRandom(DIVISION_DEMOTION_LINES)(ctx);
      break;
    case 'demoted_tier':
      title = '🚨 ¡Caída libre de liga!';
      color = 0x8b0000; // rojo intenso
      description = pickRandom(TIER_DROP_LINES)(ctx);
      break;
    case 'lp_loss':
      title = '📉 Pérdida de LP';
      color = COLORS.tilt;
      description = pickRandom(LP_LOSS_LINES)(ctx);
      break;
    case 'placed':
      title = '🎉 Primer rango de la temporada';
      color = COLORS.gold;
      description = `Riot por fin te dio un lugar: **${afterText}**. Ya puedes decir que eres ${formatRankLabel(after)} sin que sea completamente mentira.`;
      break;
    case 'unranked':
      title = '💀 Te quedaste sin rango';
      color = COLORS.neutral;
      description = `Te quedaste sin rango en ${queueLabel}. Respira: es solo una temporada... hasta que vuelvas a perder otra.`;
      break;
    case 'demoted':
      // Compatibilidad con el clasificador simple.
      title = '📉 Descenso';
      color = COLORS.loss;
      description = `De **${beforeText}** a **${afterText}**. Un pésame sincero para tus LP y para quienes te tocaron de compañeros.`;
      break;
  }

  return new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: `${user.gameName}#${user.tagLine}` })
    .setTitle(title)
    .setDescription(description)
    .addFields(
      { name: 'Antes', value: beforeText, inline: true },
      { name: 'Ahora', value: afterText, inline: true },
    )
    .setFooter({ text: `League-V4 · ${queueLabel}` })
    .setTimestamp(new Date());
}
