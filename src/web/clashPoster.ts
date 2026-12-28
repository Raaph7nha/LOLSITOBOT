import { EmbedBuilder } from 'discord.js';
import { CLASH_ROLES, COLORS } from '../config/constants.js';
import type { ClashRoster, ClashRosterRole } from '../types/app.js';
import { logger } from '../utils/logger.js';
import { uploadEventBanner } from '../services/cloudinaryService.js';
import { publishCardToForumGallery } from '../services/forumGalleryService.js';
import { generateSquadContent, type SquadMemberFacts } from '../services/geminiService.js';
import {
  dataDragonSplashUrl,
  generateWithCloudflare,
  normalizeChampionSplashKey,
  readCloudflareImageConfig,
} from '../services/roastImageService.js';
import type { WebContext } from './context.js';

/**
 * Disparo automático del roster Clash 5/5 (portal web LIGOLEYEN):
 *
 * 1. Hechos reales de los 5 estandartes (Riot ID, rango y campeón elegido).
 * 2. UNA llamada a `GEMINI_TEXT_MODEL` (default `gemini-3.5-flash-lite`) que
 *    devuelve JSON con `hypeCopy` + `imagePrompt` (reutiliza
 *    `generateSquadContent`).
 * 3. Cloudflare Workers AI (`@cf/black-forest-labs/flux-2-dev`, fallback
 *    automático `@cf/leonardo/phoenix-1.0` con `negative_prompt`) →
 *    Cloudinary (`ligoleyen/squads`) → `poster_url` en `clash_rosters`.
 * 4. Fallback garantizado: splash oficial de Data Dragon del primer campeón.
 * 5. Anuncio oficial en #clash-torneos (`config.eventsChannelId`, default
 *    `1557904479213461615`) mencionando a los 5 integrantes.
 * 6. Tarjeta visual OPCIONAL en el Canal de Foro en modo galería
 *    (`FORUM_GALLERY_CHANNEL_ID`): post "⚔️ Clash 5/5" con el póster de
 *    Cloudinary (`ligoleyen/squads`) como portada y la etiqueta `Clash`
 *    auto-asignada; #clash-torneos queda intacto como respaldo/paralelo.
 *
 * Se ejecuta fire-and-forget después de la transición atómica `open →
 * confirmed`; cualquier fallo se loguea y nunca rompe la respuesta HTTP.
 */

/** Carpeta fija de Cloudinary para los pósteres de escuadras (compartida). */
const SQUAD_POSTER_FOLDER = 'ligoleyen/squads';

/** Etiqueta legible de cada línea del roster. */
export const CLASH_ROLE_LABELS: Record<ClashRosterRole, string> = {
  TOP: 'Top',
  JUNGLE: 'Jungle',
  MIDDLE: 'Mid',
  BOTTOM: 'Bot',
  UTILITY: 'Support',
};

/** Emoji de cada línea (decoración del anuncio). */
const CLASH_ROLE_EMOJIS: Record<ClashRosterRole, string> = {
  TOP: '⚔️',
  JUNGLE: '🌲',
  MIDDLE: '🔥',
  BOTTOM: '🏹',
  UTILITY: '🛡️',
};

/**
 * Prompt de respaldo para Flux cuando Gemini no devuelve `imagePrompt`: los
 * campeones elegidos posando como escuadra, sin texto en la imagen.
 */
export function buildClashFallbackImagePrompt(championNames: readonly string[]): string {
  const champions = championNames.filter(Boolean);
  const roster =
    champions.length > 0
      ? champions.join(', ')
      : 'a heroic League of Legends team of five champions';
  return (
    `Epic cinematic group splash art of the League of Legends champions ${roster} ` +
    'posing together as a victorious Clash squad on Summoner\'s Rift, authentic Runeterra ' +
    'character designs with their iconic weapons, dramatic rim lighting, cosmic rift ' +
    'background, high-detail digital painting, League of Legends key-art vibe. ' +
    'Absolutely no text, no letters, no words, no numbers, no logos, no watermarks and no UI elements; pure artwork only.'
  );
}

/** Resumen legible del roster por línea (para el embed del anuncio). */
function lineasDelRoster(roster: ClashRoster): string[] {
  return CLASH_ROLES.map((role) => {
    const slot = roster.slots[role];
    const champion = slot?.championName ? ` — ${slot.championName}` : '';
    return `${CLASH_ROLE_EMOJIS[role]} **${CLASH_ROLE_LABELS[role]}:** ${slot?.riotId || '—'}${champion}`;
  });
}

/**
 * Pipeline completo del póster + anuncio. Nunca lanza: todos los fallos se
 * loguean (el roster queda `confirmed` de todos modos; el póster es opcional).
 */
export async function runClashFullRosterPipeline(
  ctx: WebContext,
  rosterId: number,
): Promise<void> {
  const database = ctx.services.database;
  const config = ctx.config;
  console.info(`[clash] roster #${rosterId} completo (5/5); generando póster épico`);

  // 1) Estado más reciente desde Neon (por si alguien hizo reset mientras).
  const roster = await database.getClashRoster().catch(() => null);
  if (!roster || roster.id !== rosterId) {
    logger.warn('[clash] el roster ya no existe o cambió; se omite el póster', { rosterId });
    return;
  }

  // 2) Hechos reales de los 5 estandartes.
  const members: SquadMemberFacts[] = CLASH_ROLES.map((role) => {
    const slot = roster.slots[role];
    return {
      riotId: slot?.riotId || 'sin vincular',
      roleLabel: CLASH_ROLE_LABELS[role],
      rankText: slot?.rank || 'sin elo',
      champions: slot?.championName ? [slot.championName] : [],
    };
  });

  // 3) Gemini (gemini-3.5-flash-lite): hypeCopy + imagePrompt en una llamada.
  const content = await generateSquadContent(config, {
    mode: 'Clash (5v5)',
    note: roster.title,
    members,
  });

  // 4) Imagen: Cloudflare Workers AI → Cloudinary (`ligoleyen/squads`);
  //    si falla, splash de Data Dragon del primer campeón elegido.
  const championNames = CLASH_ROLES.map((role) => roster.slots[role]?.championName).filter(
    (name): name is string => Boolean(name),
  );
  const prompt = content?.imagePrompt ?? buildClashFallbackImagePrompt(championNames);

  let posterUrl: string | null = null;
  const cfConfig = readCloudflareImageConfig();
  if (cfConfig) {
    console.info(`[clash] generando el póster con Cloudflare Workers AI (${cfConfig.model})`);
    const buffer = await generateWithCloudflare(cfConfig, prompt);
    if (buffer) {
      const uploaded = await uploadEventBanner(
        buffer,
        `clash-roster-${roster.id}`,
        SQUAD_POSTER_FOLDER,
      );
      if (uploaded.ok) {
        posterUrl = uploaded.result.secureUrl;
        console.info(`[clash] subido a Cloudinary: ${posterUrl}`);
      } else {
        console.warn(`[clash] subida a cloudinary falló: ${uploaded.message}`);
      }
    }
  } else {
    console.info('[clash] cloudflare no configurado; se usa el fallback de splash de Data Dragon');
  }
  if (!posterUrl && championNames.length > 0) {
    posterUrl = dataDragonSplashUrl(normalizeChampionSplashKey(championNames[0] as string));
    console.info(`[clash] fallback a Data Dragon: ${posterUrl}`);
  }

  if (posterUrl) {
    await database.setClashRosterPoster(roster.id, posterUrl).catch(() => undefined);
  }

  // 5) Anuncio oficial en #clash-torneos mencionando a los 5 integrantes
  //    (destino fijo intacto: respaldo/paralelo de la galería del foro).
  await anunciarRosterClash(ctx, roster, posterUrl, content?.hypeCopy ?? null);

  // 6) Tarjeta visual opcional en la galería del foro (post "⚔️ Clash 5/5"
  //    con la etiqueta `Clash` auto-asignada por nombre). Nunca lanza.
  if (ctx.client) {
    await publishCardToForumGallery(ctx.client, ctx.config.forumGalleryChannelId, {
      name: '⚔️ Clash 5/5 — Escuadra Confirmada',
      text:
        content?.hypeCopy ??
        '¡Las 5 líneas están ocupadas! El roster oficial de Clash ya tiene escuadra completa.',
      imageUrl: posterUrl,
      color: COLORS.gold,
      tag: 'Clash',
      fields: [{ name: '🛡️ Estandartes', value: lineasDelRoster(roster).join('\n') }],
      footer: 'Generado automáticamente por el portal web de LIGOLEYEN',
    });
  }

  console.info('[clash] pipeline del póster finalizado', {
    rosterId: roster.id,
    posterUrl,
    hasHypeCopy: content?.hypeCopy != null,
  });
}

/**
 * Publica el anuncio oficial del 5/5 en #clash-torneos con el póster (si se
 * generó) y las 5 menciones. Guarda el `discord_message_id` del anuncio.
 * Nunca lanza.
 */
async function anunciarRosterClash(
  ctx: WebContext,
  roster: ClashRoster,
  posterUrl: string | null,
  hypeCopy: string | null,
): Promise<void> {
  const client = ctx.client;
  if (!client) {
    logger.warn('[clash] el cliente de Discord no está disponible; no se anunció el 5/5', {
      rosterId: roster.id,
    });
    return;
  }

  const memberIds = CLASH_ROLES.map((role) => roster.slots[role]?.discordId).filter(
    (id): id is string => Boolean(id),
  );

  const embed = new EmbedBuilder()
    .setColor(COLORS.gold)
    .setTitle('⚔️ ¡Clash LIGOLEYEN confirmado — escuadra 5/5!')
    .setDescription(
      hypeCopy ??
        '¡Las 5 líneas están ocupadas! El roster oficial de Clash ya tiene escuadra completa.',
    )
    .addFields({ name: '🛡️ Estandartes', value: lineasDelRoster(roster).join('\n'), inline: false })
    .setFooter({ text: 'Generado automáticamente por el portal web de LIGOLEYEN' })
    .setTimestamp();
  if (posterUrl) embed.setImage(posterUrl);

  try {
    const channel = await client.channels.fetch(ctx.config.eventsChannelId);
    if (!channel || !channel.isSendable()) {
      logger.warn('[clash] #clash-torneos no existe o no admite mensajes', {
        channelId: ctx.config.eventsChannelId,
      });
      return;
    }
    const mensaje = await channel.send({
      content: memberIds.map((id) => `<@${id}>`).join(' '),
      embeds: [embed],
      allowedMentions: { users: memberIds },
    });
    await ctx.services.database
      .setClashRosterMessageId(roster.id, mensaje.id)
      .catch(() => undefined);
    logger.info('[clash] anuncio 5/5 publicado en #clash-torneos', {
      rosterId: roster.id,
      messageId: mensaje.id,
    });
  } catch (error) {
    logger.error('[clash] no se pudo publicar el anuncio 5/5', { rosterId: roster.id, error });
  }
}
