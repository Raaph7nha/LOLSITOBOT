import { EmbedBuilder, type User } from 'discord.js';
import { VALORANT_COLORS } from '../config/constants.js';
import type { DdragonService } from '../services/ddragonService.js';
import type { GameProfileData } from '../services/profileService.js';
import { logger } from '../utils/logger.js';
import { formatNumber } from '../utils/format.js';
import { formatRankLabel, formatSeasonRecord, tierColor } from '../utils/rank.js';
import { escapeMarkdown } from '../utils/text.js';

/** Medallas del top 3 (campeones y agentes). */
const MEDALLAS = ['🥇', '🥈', '🥉'] as const;

/**
 * Embed del comando `/perfil`: se ADAPTA automáticamente a los juegos
 * vinculados del miembro (League of Legends y/o VALORANT, de forma
 * independiente):
 *
 * - Encabezado con el usuario de Discord (autor + avatar) y las Riot IDs
 *   vinculadas (`LoL Principal`, `LoL Secundaria` si existe, y `VALORANT` si
 *   existe).
 * - Bloque **League of Legends** (solo si tiene LoL vinculado): rango
 *   Solo/Dúo y Flex con winrate, y top 3 campeones más jugados
 *   (`champion-mastery-v4` + Data Dragon para nombres e iconos).
 * - Rango de la cuenta **LoL Secundaria** (solo si existe): Solo/Dúo de la
 *   cuenta secundaria (el Top 3 de campeones es solo de la Principal).
 * - Bloque **VALORANT** (solo si tiene VALORANT vinculado): rango actual
 *   (MMR) y top 3 agentes más jugados (caché local/HenrikDev +
 *   valorant-api.com para nombres y `displayIcon`).
 * - Thumbnail dinámico: icono de perfil del invocador; si no, el retrato del
 *   agente #1; en último caso, el icono del campeón #1.
 *
 * Data Dragon es best-effort: si falla, los campeones se muestran por id y el
 * embed sigue publicándose (sin thumbnail de LoL). El mensaje que lleva este
 * embed se envía SIEMPRE con `allowedMentions: { parse: [] }` (lo aplica el
 * comando): sin @everyone/@here ni pings.
 */
export async function buildGameProfileEmbed(
  profile: GameProfileData,
  objetivo: User,
  ddragon: DdragonService,
): Promise<EmbedBuilder> {
  const { account, lol, lolSecundaria, valorant } = profile;

  // ── Data Dragon (best-effort: versión + catálogo de campeones) ──
  let version: string | null = null;
  let catalog: Awaited<ReturnType<DdragonService['getChampionCatalog']>> | null = null;
  try {
    [version, catalog] = await Promise.all([
      ddragon.getVersion(),
      ddragon.getChampionCatalog(),
    ]);
  } catch (error) {
    logger.warn('No se pudo cargar Data Dragon para /perfil; se degrada sin iconos de campeones', {
      discordId: account.discordId,
      error,
    });
  }

  // ── Encabezado: usuario de Discord + Riot IDs vinculadas ──
  const nombreDiscord = objetivo.globalName ?? objetivo.username;
  const lineasIdentidad: string[] = [];
  if (lol) lineasIdentidad.push(`🎮 **LoL Principal:** **${escapeMarkdown(lol.riotId)}**`);
  if (lolSecundaria) {
    lineasIdentidad.push(`🎮 **LoL Secundaria:** **${escapeMarkdown(lolSecundaria.riotId)}**`);
  }
  if (valorant) lineasIdentidad.push(`🎯 **VALORANT:** **${escapeMarkdown(valorant.riotId)}**`);

  const titulo =
    lol && valorant
      ? '🎮🎯 League of Legends + VALORANT'
      : valorant
        ? '🎯 VALORANT'
        : '🎮 League of Legends';

  const embed = new EmbedBuilder()
    .setColor(lol?.ranks ? tierColor(lol.ranks.solo.tier) : VALORANT_COLORS.brand)
    .setAuthor({ name: nombreDiscord, iconURL: objetivo.displayAvatarURL() })
    .setTitle(titulo)
    .setDescription(lineasIdentidad.join('\n'));

  // ── Bloque League of Legends (solo si tiene LoL vinculado) ──
  if (lol) {
    for (const [etiqueta, rank] of [
      ['🛡️ Solo/Dúo', lol.ranks?.solo ?? null],
      ['🌈 Flex 5v5', lol.ranks?.flex ?? null],
    ] as const) {
      let valor: string;
      if (!lol.ranks) {
        valor = 'No se pudo consultar el rango ahora mismo.';
      } else if (!rank || !rank.tier) {
        valor = 'Sin clasificar\nSin partidas clasificatorias esta temporada.';
      } else {
        // Winrate incluido vía `formatSeasonRecord` (WR · WV / LD).
        valor = `**${formatRankLabel(rank)}** · ${rank.leaguePoints} LP\n${formatSeasonRecord(rank)}`;
      }
      embed.addFields({ name: etiqueta, value: valor, inline: true });
    }

    let masteryValue = 'Todavía no hay datos de maestría para esta cuenta.';
    if (lol.masteries === null) {
      masteryValue = 'No se pudo consultar la maestría ahora mismo.';
    } else if (lol.masteries.length > 0) {
      masteryValue = lol.masteries
        .map((mastery, index) => {
          const champion = catalog?.byKey.get(mastery.championId);
          const championName = escapeMarkdown(champion?.name ?? `Campeón #${mastery.championId}`);
          const linkedName = champion?.iconUrl
            ? `[${championName}](${champion.iconUrl})`
            : championName;
          return `${MEDALLAS[index] ?? '•'} ${linkedName} — **${formatNumber(mastery.championPoints)}** pts · Nv. ${mastery.championLevel}`;
        })
        .join('\n');
    }
    embed.addFields({ name: '🏆 Top 3 campeones más jugados', value: masteryValue, inline: false });
  }

  // ── Rango de la cuenta LoL Secundaria (solo si existe) ──
  if (lolSecundaria) {
    let valor: string;
    if (!lolSecundaria.ranks) {
      valor = 'No se pudo consultar el rango ahora mismo.';
    } else {
      const solo = lolSecundaria.ranks.solo;
      valor =
        solo.tier
          ? `**${formatRankLabel(solo)}** · ${solo.leaguePoints} LP\n${formatSeasonRecord(solo)}`
          : 'Sin clasificar\nSin partidas clasificatorias esta temporada.';
    }
    embed.addFields({ name: '♻️ LoL Secundaria (Solo/Dúo)', value: valor, inline: true });
  }

  // ── Bloque VALORANT (solo si tiene VALORANT vinculado) ──
  if (valorant) {
    let rankValue: string;
    if (valorant.rank) {
      const etiqueta = valorant.rank.etiqueta ?? valorant.rank.tier;
      const detalle = [
        `**${escapeMarkdown(etiqueta)}**`,
        `${valorant.rank.rankTier} RR`,
        valorant.rank.elo !== null ? `${formatNumber(valorant.rank.elo)} MMR` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      rankValue = detalle;
    } else {
      rankValue = 'Sin rango clasificatorio (o la API de rango no respondió).';
    }
    embed.addFields({ name: '🎯 Rango actual (MMR)', value: rankValue, inline: true });

    let agentesValue: string;
    if (valorant.agentesNoDisponibles || valorant.topAgentes.length === 0) {
      agentesValue =
        'Aún no hay partidas registradas para calcular tus agentes más jugados.';
    } else {
      agentesValue = valorant.topAgentes
        .map((agente, index) => {
          const nombre = escapeMarkdown(agente.nombre);
          const linkedName = agente.iconoUrl ? `[${nombre}](${agente.iconoUrl})` : nombre;
          const partidas = agente.partidas === 1 ? '1 partida' : `${agente.partidas} partidas`;
          return `${MEDALLAS[index] ?? '•'} ${linkedName} — **${partidas}**`;
        })
        .join('\n');
    }
    embed.addFields({
      name: '🕵️ Top 3 agentes más jugados',
      value: agentesValue,
      inline: false,
    });
  }

  // ── Thumbnail dinámico: icono de perfil → agente #1 → campeón #1 ──
  let thumbnail: string | null = null;
  if (lol?.summoner && version) {
    thumbnail = ddragon.getProfileIconUrl(lol.summoner.profileIconId, version);
  }
  if (!thumbnail) thumbnail = valorant?.topAgentes[0]?.iconoUrl ?? null;
  if (!thumbnail && lol?.masteries && lol.masteries.length > 0 && catalog) {
    const primerCampeon = lol.masteries[0];
    if (primerCampeon) {
      thumbnail = catalog.byKey.get(primerCampeon.championId)?.iconUrl ?? null;
    }
  }
  if (thumbnail) embed.setThumbnail(thumbnail);

  // ── Footer con las fuentes realmente usadas ──
  const fuentes: string[] = [];
  if (lol) fuentes.push(version ? `Riot API · Data Dragon ${version}` : 'Riot API');
  if (valorant) fuentes.push('HenrikDev · valorant-api.com');
  embed
    .setFooter({ text: fuentes.join(' · ') || 'LOLSITO' })
    .setTimestamp(new Date());

  return embed;
}
