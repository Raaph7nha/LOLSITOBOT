import {
  ChannelType,
  EmbedBuilder,
  type Client,
  type ForumChannel,
  type MessageMentionOptions,
} from 'discord.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/**
 * Canal de Foro de Discord (modo galería) — tarjetas visuales de LOLSITO.
 *
 * Publica cada tarjeta visual (Carry MVP, Racha de derrotas, `/comentario` o
 * Clash 5/5) como un POST del foro (`forum.threads.create`) con:
 *
 * - `name`: título corto y llamativo según el evento (límite de Discord: 100
 *   caracteres; se trunca por seguridad).
 * - `message`: embed con el texto generado por `GEMINI_TEXT_MODEL`
 *   (default `gemini-3.5-flash-lite`, con fallback local) y la `image.url` de
 *   Cloudinary (`ligoleyen/roasts` o `ligoleyen/squads`) para que Discord la
 *   muestre como portada de la galería.
 * - `appliedTags`: la etiqueta del foro cuyo nombre coincida (sin distinguir
 *   mayúsculas/acentos) con una de `FORUM_GALLERY_TAGS` (`Carry`, `Derrotas`,
 *   `Clash`, `Roast`, `Ranking`, `Digest`); si ninguna coincide, el post se
 *   publica sin etiquetas.
 * - `allowedMentions` opcional del mensaje del hilo (p. ej. la mención del
 *   jugador en las tarjetas en vivo, o `{ parse: [] }` en digest/backfill).
 *
 * Con `FORUM_GALLERY_CHANNEL_ID` configurado este foro es el DESTINO
 * PRINCIPAL de las publicaciones de LOLSITO (alertas automáticas,
 * `/comentario`, `POST /api/posts/publish-ranking` y digest): `#reportes-lolsito`
 * queda solo como fallback de emergencia. Sin la variable (o si el canal no es
 * `ChannelType.GuildForum`) la función devuelve `published: false` sin tocar
 * nada y el llamador usa su fallback. Ningún fallo lanza ni interrumpe el
 * flujo llamador.
 */

/**
 * Etiquetas de foro que se auto-asignan a las publicaciones (coincidencia por
 * nombre): tarjetas de roast (`Carry`, `Derrotas`, `Roast`), escuadra Clash
 * (`Clash`), ranking del portal (`Ranking`) y digest anti-spotlight (`Digest`).
 */
export const FORUM_GALLERY_TAGS = [
  'Carry',
  'Derrotas',
  'Clash',
  'Roast',
  'Ranking',
  'Digest',
] as const;

export type ForumGalleryTagName = (typeof FORUM_GALLERY_TAGS)[number];

/** Una tarjeta visual lista para publicarse como post del foro. */
export interface ForumGalleryCard {
  /** Título corto y llamativo del post (se trunca a 100 caracteres). */
  name: string;
  /** Texto del embed: copy de `gemini-3.5-flash-lite` (o fallback local). */
  text: string;
  /** URL de Cloudinary (`ligoleyen/roasts` / `ligoleyen/squads`); portada de la galería. */
  imageUrl: string | null;
  /** Color del embed (coherente con el trigger/evento). */
  color: number;
  /**
   * Etiqueta del foro a auto-asignar si existe por nombre; `null` = publicar
   * sin etiquetas (p. ej. el digest anti-spotlight).
   */
  tag: ForumGalleryTagName | null;
  /**
   * Campos extra del embed (estadísticas de la partida, estandartes, …).
   * `inline: true` los muestra compactos en línea (Invocador, Campeón, KDA,
   * Cola / LP, Racha); default `false`.
   */
  fields?: ReadonlyArray<{ name: string; value: string; inline?: boolean }>;
  /** Pie de página opcional del embed. */
  footer?: string | null;
  /**
   * Controles de menciones del mensaje del hilo (pasados a
   * `forum.threads.create`): las tarjetas en vivo llevan la mención del
   * jugador; digest y backfill usan `{ parse: [] }` para no pinguear a nadie.
   */
  allowedMentions?: MessageMentionOptions;
}

/** Resultado estructurado del intento de publicación (nunca lanza). */
export interface ForumGalleryPublishResult {
  /** ¿Se creó el post del foro? */
  published: boolean;
  /** ID del post creado (null si no se publicó). */
  threadId: string | null;
  /** URL pública del post (null si no se publicó). */
  threadUrl: string | null;
  /** Nombre de la etiqueta aplicada por coincidencia (null si ninguna coincidió). */
  appliedTagName: string | null;
  /** Motivo del no-publicado (`disabled`, `not-forum`, `error`); null si publicó. */
  skippedReason: 'disabled' | 'not-forum' | 'error' | null;
}

/** Normaliza un nombre de etiqueta: minúsculas, sin acentos ni espacios extra. */
export function normalizeForumTagName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Busca en las etiquetas disponibles del foro una coincidencia por nombre con
 * la etiqueta deseada (`Carry`, `Derrotas`, `Clash`, `Roast`), ignorando
 * mayúsculas y acentos. Devuelve `{ id, name }` o null si ninguna coincide.
 */
export function findForumTagByName(
  tags: readonly { id: string; name: string }[],
  wanted: ForumGalleryTagName,
): { id: string; name: string } | null {
  const wantedNormalized = normalizeForumTagName(wanted);
  for (const tag of tags) {
    if (normalizeForumTagName(tag.name) === wantedNormalized) {
      return { id: tag.id, name: tag.name };
    }
  }
  return null;
}

/** Construye el embed de la tarjeta: texto + portada de Cloudinary + extras. */
export function buildForumCardEmbed(card: ForumGalleryCard): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(card.color)
    .setDescription(truncate(card.text, 4000))
    .setTimestamp();
  // La imagen de Cloudinary viaja como `image` del embed: Discord la muestra
  // como portada del post en el modo galería del foro.
  if (card.imageUrl) embed.setImage(card.imageUrl);
  for (const field of card.fields ?? []) {
    embed.addFields({
      name: truncate(field.name, 256),
      value: truncate(field.value, 1024),
      inline: field.inline ?? false,
    });
  }
  if (card.footer) embed.setFooter({ text: truncate(card.footer, 2048) });
  return embed;
}

/**
 * Publica una tarjeta visual como post de un Canal de Foro en modo galería
 * (`forum.threads.create`). Nunca lanza: sin `FORUM_GALLERY_CHANNEL_ID`, si el
 * canal no es `GuildForum`, si faltan permisos o si la API falla, devuelve el
 * resultado estructurado con el motivo (el flujo llamador continúa intacto).
 */
export async function publishCardToForumGallery(
  client: Client,
  channelId: string | null,
  card: ForumGalleryCard,
): Promise<ForumGalleryPublishResult> {
  const notPublished = (
    skippedReason: ForumGalleryPublishResult['skippedReason'],
    appliedTagName: string | null = null,
  ): ForumGalleryPublishResult => ({
    published: false,
    threadId: null,
    threadUrl: null,
    appliedTagName,
    skippedReason,
  });

  // 1) Opt-in: sin canal configurado la galería está desactivada.
  if (!channelId) return notPublished('disabled');

  // 2) El canal debe ser un foro (GuildForum); cualquier otro tipo se ignora.
  let forum: ForumChannel;
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildForum) {
      logger.warn('[forum] FORUM_GALLERY_CHANNEL_ID no apunta a un Canal de Foro; galería desactivada', {
        channelId,
        channelType: channel?.type ?? null,
      });
      return notPublished('not-forum');
    }
    forum = channel;
  } catch (error) {
    logger.error('[forum] no se pudo acceder al canal de foro de la galería', { channelId, error });
    return notPublished('error');
  }

  // 3) Etiqueta del foro por coincidencia de nombre (Carry/Derrotas/Clash/Roast);
  //    `tag: null` (digest) publica sin etiquetas.
  const matchedTag = card.tag
    ? findForumTagByName(forum.availableTags ?? [], card.tag)
    : null;
  const appliedTags = matchedTag ? [matchedTag.id] : [];
  if (!matchedTag) {
    logger.debug('[forum] el foro no tiene una etiqueta con el nombre esperado', {
      channelId,
      wantedTag: card.tag,
      availableTags: (forum.availableTags ?? []).map((tag: { name: string }) => tag.name),
    });
  }

  // 4) Creación del post: título del evento + embed con texto e imagen de
  //    Cloudinary (portada de la galería) + etiqueta auto-asignada.
  try {
    const thread = await forum.threads.create({
      name: truncate(card.name, 100),
      message: {
        embeds: [buildForumCardEmbed(card)],
        ...(card.allowedMentions ? { allowedMentions: card.allowedMentions } : {}),
      },
      appliedTags,
    });
    const threadUrl = `https://discord.com/channels/${forum.guildId}/${thread.id}`;
    logger.info('[forum] tarjeta visual publicada en la galería del foro', {
      channelId,
      threadId: thread.id,
      cardName: card.name,
      tag: matchedTag?.name ?? null,
      imageUrl: card.imageUrl,
    });
    return {
      published: true,
      threadId: thread.id,
      threadUrl,
      appliedTagName: matchedTag?.name ?? null,
      skippedReason: null,
    };
  } catch (error) {
    logger.error('[forum] no se pudo crear el post de la tarjeta en el foro', {
      channelId,
      cardName: card.name,
      error,
    });
    return notPublished('error', matchedTag?.name ?? null);
  }
}
