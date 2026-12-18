import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { AssetRef, BuildView, ItemSetView } from '../services/buildService.js';
import {
  formatNumber,
  formatPercent,
} from '../utils/format.js';
import { escapeMarkdown } from '../utils/text.js';
import { assetLink } from './shared.js';

const MISSING = 'Sin datos disponibles para esta combinación.';

function itemLine(items: AssetRef[]): string {
  return items.map((item) => assetLink(item, true)).join(' + ');
}

function itemStats(set: ItemSetView): string {
  const parts: string[] = [];
  if (set.pickRate !== null) parts.push(`Pick ${formatPercent(set.pickRate)}`);
  if (set.winRate !== null) parts.push(`WR ${formatPercent(set.winRate)}`);
  return parts.length > 0 ? `\n${parts.join(' · ')}` : '';
}

function setValue(set: ItemSetView | null, separator: ' + ' | ' → '): string {
  if (!set) return MISSING;
  const items = set.items.map((item) => assetLink(item, true));
  return `${items.join(separator)}${itemStats(set)}`;
}

export function buildBuildEmbed(view: BuildView): EmbedBuilder {
  const summaryParts: string[] = [];
  if (view.summary) {
    if (view.summary.tier !== null) summaryParts.push(`Tier **${view.summary.tier}**`);
    if (view.summary.games > 0) {
      summaryParts.push(`WR **${formatPercent(view.summary.winRate)}**`);
    }
    if (view.summary.pickRate !== null) {
      summaryParts.push(`Pick **${formatPercent(view.summary.pickRate)}**`);
    }
    summaryParts.push(`**${formatNumber(view.summary.games)}** partidas analizadas`);
  }
  const description = [
    summaryParts.length > 0 ? summaryParts.join(' · ') : null,
    `Rol: **${view.positionLabel}** · Datos de **OP.GG**`,
  ]
    .filter((part): part is string => part !== null)
    .join('\n');

  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(`⚔️ Build de ${escapeMarkdown(view.champion.name)} · ${view.positionLabel}`)
    .setDescription(description)
    .setThumbnail(view.champion.iconUrl)
    .setImage(view.champion.splashUrl);
  if (view.sourceUrl) embed.setURL(view.sourceUrl);

  if (view.runes) {
    const lines = [
      `**${escapeMarkdown(view.runes.primaryPage || 'Página principal')}**`,
      view.runes.primaryRunes.map((rune) => assetLink(rune)).join(' › '),
      `**${escapeMarkdown(view.runes.secondaryPage || 'Página secundaria')}**`,
      view.runes.secondaryRunes.map((rune) => assetLink(rune)).join(' + '),
    ];
    if (view.runes.shards.length > 0) {
      lines.push(`**Fragmentos:** ${view.runes.shards.map(escapeMarkdown).join(' · ')}`);
    }
    if (view.runes.pickRate !== null) {
      lines.push(`Pick rate: **${formatPercent(view.runes.pickRate)}**`);
    }
    embed.addFields({ name: '🔮 Runas', value: lines.join('\n'), inline: false });
  } else {
    embed.addFields({ name: '🔮 Runas', value: MISSING, inline: false });
  }

  if (view.spells) {
    const pickRate =
      view.spells.pickRate === null
        ? ''
        : `\nPick rate: **${formatPercent(view.spells.pickRate)}**`;
    embed.addFields({
      name: '✨ Hechizos de invocador',
      value: `${view.spells.spells.map((spell) => assetLink(spell)).join(' + ')}${pickRate}`,
      inline: false,
    });
  } else {
    embed.addFields({ name: '✨ Hechizos de invocador', value: MISSING, inline: false });
  }

  if (view.skills) {
    const lines = [
      `**Prioridad de maxeo:** ${view.skills.priority.join(' › ')}`,
      `**Niveles 1–${view.skills.order.length}:** \`${view.skills.order.join(' ')}\``,
    ];
    if (view.skills.pickRate !== null) {
      lines.push(`Pick rate: **${formatPercent(view.skills.pickRate)}**`);
    }
    embed.addFields({ name: '📈 Habilidades', value: lines.join('\n'), inline: false });
  } else {
    embed.addFields({ name: '📈 Habilidades', value: MISSING, inline: false });
  }

  embed.addFields({
    name: '🛒 Objetos iniciales',
    value: setValue(view.starter, ' + '),
    inline: false,
  });

  const coreParts: string[] = [];
  if (view.core) coreParts.push(setValue(view.core, ' → '));
  if (view.boots) coreParts.push(`**Botas:** ${setValue(view.boots, ' + ')}`);
  embed.addFields({
    name: '⚔️ Núcleo y botas',
    value: coreParts.length > 0 ? coreParts.join('\n') : MISSING,
    inline: false,
  });

  const situational = view.situational
    .map((slot) => `**${slot.slot}:** ${slot.items.map((item) => assetLink(item)).join(' · ')}`)
    .join('\n');
  embed.addFields({
    name: '🧩 Situacionales',
    value: situational || MISSING,
    inline: false,
  });

  embed
    .setFooter({
      text: `Fuente: OP.GG (todos los rangos) · Iconos y nombres: Data Dragon ${view.ddragonVersion}`,
    })
    .setTimestamp(new Date());

  return embed;
}
