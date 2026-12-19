import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext } from '../types/bot.js';
import type { CustomEvent } from '../types/app.js';
import { deleteCloudinaryAsset } from './cloudinaryService.js';
import { scheduledEventUrl } from './discordEventService.js';
import { formatBogotaDateTime } from '../utils/time.js';
import { logger } from '../utils/logger.js';
import { escapeMarkdown } from '../utils/text.js';

/**
 * Eventos personalizados (`/crear-evento`): ARAM con amigos, watch party,
 * otros juegos…
 *
 * - Botones de asistencia (✅ Voy / 🤔 Tal vez / ❌ Paso) que actualizan
 *   `going_ids`/`maybe_ids` (JSONB) en Neon y repintan el anuncio.
 * - Avisos del scheduler: **1 hora antes** (menciona a Voy + Tal vez con el
 *   enlace al evento nativo) y **al iniciar** (marca `status = 'started'`).
 *   Ambos deduplican atómicamente (`reminded_1h_at` / `started_announced_at`),
 *   de modo que un reinicio de Render nunca repite avisos.
 */

/** Ventana del aviso «1 hora antes» (ms). */
const REMINDER_WINDOW_MS = 3_600_000;

// ── Embed + botones del anuncio ─────────────────────────────────────────────

/** Embed del anuncio del evento (publicación + repintado tras cada RSVP). */
export function buildCustomEventEmbed(
  event: CustomEvent,
  eventUrl?: string | null,
): EmbedBuilder {
  const started = event.status === 'started';
  const lines: string[] = [
    `🕘 **Inicio:** ${formatBogotaDateTime(Date.parse(event.startsAt))} (hora Colombia)`,
  ];
  if (eventUrl) lines.push(`📅 **Evento de Discord:** ${eventUrl}`);
  if (event.description) lines.push(`📝 ${escapeMarkdown(event.description)}`);
  lines.push('');
  lines.push(`✅ **Voy (${event.goingIds.length})**`);
  lines.push(
    event.goingIds.length > 0
      ? event.goingIds.map((id) => `• <@${id}>`).join('\n')
      : '_Nadie anotado todavía. ¡Sé el primero con **Voy**!_',
  );
  lines.push('');
  lines.push(`🤔 **Tal vez (${event.maybeIds.length})**`);
  lines.push(
    event.maybeIds.length > 0
      ? event.maybeIds.map((id) => `• <@${id}>`).join('\n')
      : '_Sin respuestas «tal vez» por ahora._',
  );

  const embed = new EmbedBuilder()
    .setColor(started ? COLORS.neutral : COLORS.brand)
    .setTitle(started ? `🟢 ${event.title} — ¡EN CURSO!` : `🎉 ${event.title}`)
    .setDescription(lines.join('\n'))
    .setFooter({
      text: started
        ? `Evento #${event.id} · inscripciones cerradas`
        : `Evento #${event.id} · Apúntate con los botones`,
    })
    .setTimestamp(new Date(event.startsAt));
  // Banner IA hostado en Cloudinary (URL persistida en custom_events.banner_url):
  // se reutiliza en el anuncio inicial y en cada repintado, sin nuevas llamadas.
  if (event.bannerUrl) embed.setImage(event.bannerUrl);
  return embed;
}

/**
 * Botones de asistencia `customevent:<accion>:<id>` (solo mientras el evento
 * está 'scheduled'; al iniciar se retiran).
 */
export function buildCustomEventComponents(
  eventId: number,
  started: boolean,
): ActionRowBuilder<ButtonBuilder>[] {
  if (started) return [];
  const row = (customId: string, label: string, emoji: string, style: ButtonStyle) =>
    new ButtonBuilder()
      .setCustomId(`customevent:${customId}:${eventId}`)
      .setLabel(label)
      .setEmoji(emoji)
      .setStyle(style);

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      row('going', 'Voy', '✅', ButtonStyle.Success),
      row('maybe', 'Tal vez', '🤔', ButtonStyle.Secondary),
      row('remove', 'Paso', '❌', ButtonStyle.Danger),
    ),
  ];
}

/** URL del evento nativo de Discord del evento personalizado (null si no hay). */
export function customEventNativeUrl(event: CustomEvent): string | null {
  return event.discordEventId
    ? scheduledEventUrl(event.guildId, event.discordEventId)
    : null;
}

// ── Botones de asistencia (Voy / Tal vez / Paso) ─────────────────────────────

/**
 * Enrutador de `customevent:going:<id>`, `customevent:maybe:<id>` y
 * `customevent:remove:<id>`: actualiza `going_ids`/`maybe_ids` en Neon y
 * repinta el anuncio.
 */
export async function handleCustomEventButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const [, action, idText] = interaction.customId.split(':');
  const eventId = Number(idText);
  if (!Number.isInteger(eventId) || eventId <= 0) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  const event = await context.database.getCustomEvent(eventId);
  if (!event) {
    await interaction.reply({
      content: '⚠️ Este evento ya no existe.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (event.status !== 'scheduled') {
    await interaction.reply({
      content: '⚠️ Este evento ya comenzó; las inscripciones están cerradas.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const userId = interaction.user.id;
  if (action === 'going') {
    await context.database.setCustomEventRsvp(eventId, userId, 'going');
    await refreshCustomEventMessage(context, eventId);
    await interaction.reply({
      content:
        '✅ ¡Anotado! Te recordaremos 1 hora antes y cuando el evento empiece.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (action === 'maybe') {
    await context.database.setCustomEventRsvp(eventId, userId, 'maybe');
    await refreshCustomEventMessage(context, eventId);
    await interaction.reply({
      content: '🤔 Anotado como **Tal vez**. Te recordaremos 1 hora antes del inicio.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (action === 'remove') {
    await context.database.setCustomEventRsvp(eventId, userId, 'remove');
    await refreshCustomEventMessage(context, eventId);
    await interaction.reply({
      content: '❌ Has salido del evento. Si cambias de opinión, vuelve a anotarte.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
}

/** Repinta el anuncio tras un cambio de asistencia (best effort; nunca lanza). */
export async function refreshCustomEventMessage(
  context: BotContext,
  eventId: number,
): Promise<void> {
  const event = await context.database.getCustomEvent(eventId);
  if (!event || !event.messageId) return;
  try {
    const channel = await context.client.channels.fetch(event.channelId);
    if (!channel || !channel.isTextBased()) return;
    const message = await channel.messages.fetch(event.messageId);
    await message.edit({
      embeds: [buildCustomEventEmbed(event, customEventNativeUrl(event))],
      components: buildCustomEventComponents(event.id, event.status === 'started'),
    });
  } catch (error) {
    logger.warn('No se pudo actualizar el anuncio del evento personalizado', {
      eventId,
      error,
    });
  }
}

// ── Avisos del scheduler (1 h antes y al iniciar) ────────────────────────────

/**
 * Barrido de avisos de eventos personalizados (lo invoca el scheduler en cada
 * tick, ~60 s):
 * - **1 hora antes:** `starts_at <= NOW() + 1h`, `starts_at > NOW()` y
 *   `reminded_1h_at IS NULL` → se marca atómicamente y se envía el aviso
 *   mencionando a `going_ids` + `maybe_ids` con el enlace al evento nativo.
 * - **Al iniciar:** `starts_at <= NOW()` y `started_announced_at IS NULL` → se
 *   marca atómicamente, pasa a `status = 'started'` y se anuncia el inicio
 *   mencionando a los inscritos.
 */
export async function runCustomEventReminders(context: BotContext): Promise<void> {
  const db = context.database;
  const events = await db.listPendingCustomEvents();
  const nowMs = Date.now();

  for (const event of events) {
    const startsMs = Date.parse(event.startsAt);
    if (Number.isNaN(startsMs)) continue;

    // Al iniciar (o ya pasó y nunca se anunció).
    if (startsMs <= nowMs) {
      const claimed = await db.claimCustomEventStarted(event.id);
      if (!claimed) continue;
      await announceCustomEventStart(context, event);
      continue;
    }

    // 1 hora antes.
    if (startsMs <= nowMs + REMINDER_WINDOW_MS && event.reminded1hAt === null) {
      const claimed = await db.claimCustomEventReminder1h(event.id);
      if (!claimed) continue;
      await sendCustomEventReminder(context, event);
    }
  }
}

/** Menciones (únicas) de Voy + Tal vez para los avisos. */
function rsvpMentions(event: CustomEvent): string[] {
  return [...new Set([...event.goingIds, ...event.maybeIds])].map((id) => `<@${id}>`);
}

/** Aviso «empieza en 1 hora» en el canal del evento, mencionando a los inscritos. */
async function sendCustomEventReminder(
  context: BotContext,
  event: CustomEvent,
): Promise<void> {
  const eventUrl = customEventNativeUrl(event);
  const embed = new EmbedBuilder()
    .setColor(COLORS.tilt)
    .setTitle(`⏰ «${event.title}» empieza en 1 hora`)
    .setDescription(
      [
        `🕘 **Inicio:** ${formatBogotaDateTime(Date.parse(event.startsAt))} (hora Colombia)`,
        eventUrl ? `📅 **Evento de Discord:** ${eventUrl}` : null,
        `✅ Confirmados: **${event.goingIds.length}** · 🤔 Tal vez: **${event.maybeIds.length}**`,
      ]
        .filter((line): line is string => line !== null)
        .join('\n'),
    )
    .setTimestamp(new Date(event.startsAt));
  // Reutiliza la misma banner_url del evento (sin volver a llamar a Gemini ni
  // a Cloudinary).
  if (event.bannerUrl) embed.setImage(event.bannerUrl);

  try {
    const channel = await context.client.channels.fetch(event.channelId);
    if (!channel || !channel.isSendable()) return;
    const mentions = rsvpMentions(event);
    await channel.send({
      content: mentions.length > 0 ? mentions.join(' ') : undefined,
      embeds: [embed],
    });
    logger.info('Recordatorio 1h de evento personalizado enviado', { eventId: event.id });
  } catch (error) {
    logger.warn('No se pudo enviar el recordatorio 1h del evento personalizado', {
      eventId: event.id,
      error,
    });
  }
}

/** Anuncio de inicio: menciona a los inscritos y cierra inscripciones en el anuncio original. */
async function announceCustomEventStart(
  context: BotContext,
  event: CustomEvent,
): Promise<void> {
  const eventUrl = customEventNativeUrl(event);
  const detailLines = [
    eventUrl ? `📅 **Evento de Discord:** ${eventUrl}` : null,
    `✅ Confirmados: **${event.goingIds.length}** · 🤔 Tal vez: **${event.maybeIds.length}**`,
  ].filter((line): line is string => line !== null);

  const embed = new EmbedBuilder()
    .setColor(COLORS.win)
    .setTitle(`🟢 ¡«${event.title}» ha empezado!`)
    .setDescription(
      detailLines.length > 0 ? detailLines.join('\n') : 'El evento ha empezado. 🎉',
    )
    .setTimestamp(new Date(event.startsAt));
  // Reutiliza la misma banner_url del evento (sin volver a llamar a Gemini ni
  // a Cloudinary).
  if (event.bannerUrl) embed.setImage(event.bannerUrl);

  try {
    const channel = await context.client.channels.fetch(event.channelId);
    if (channel && channel.isSendable()) {
      const mentions = rsvpMentions(event);
      await channel.send({
        content: mentions.length > 0 ? mentions.join(' ') : undefined,
        embeds: [embed],
      });
    }
  } catch (error) {
    logger.warn('No se pudo enviar el anuncio de inicio del evento personalizado', {
      eventId: event.id,
      error,
    });
  }

  // Cierra inscripciones en el anuncio original: embed «EN CURSO» sin botones
  // (best effort; si el mensaje ya no existe, solo queda el WARN).
  if (event.messageId) {
    try {
      const channel = await context.client.channels.fetch(event.channelId);
      if (channel && channel.isTextBased()) {
        const message = await channel.messages.fetch(event.messageId);
        await message.edit({
          embeds: [buildCustomEventEmbed({ ...event, status: 'started' }, eventUrl)],
          components: [],
        });
      }
    } catch (error) {
      logger.warn('No se pudo marcar el anuncio del evento como iniciado', {
        eventId: event.id,
        error,
      });
    }
  }

  logger.info('Evento personalizado anunciado como iniciado', { eventId: event.id });
}

// ── Limpieza del banner al eliminar el evento ────────────────────────────────

/**
 * Limpieza best effort tras eliminar un evento personalizado: si ningún otro
 * evento referencia el mismo `banner_public_id` (el asset ya no está
 * «cacheado»/en uso), invalida la fila de `event_banners` y elimina la imagen
 * de Cloudinary. Nunca lanza: los fallos quedan en DEBUG.
 */
export async function cleanupEventBanner(
  context: BotContext,
  event: CustomEvent,
): Promise<void> {
  const publicId = event.bannerPublicId;
  if (!publicId) return;
  try {
    const stillUsed = await context.database.countCustomEventsUsingBanner(publicId, event.id);
    if (stillUsed > 0) return; // Otro evento sigue usando el mismo asset.
    await context.database.deleteEventBannerByPublicId(publicId);
    await deleteCloudinaryAsset(publicId);
    logger.info('Banner del evento eliminado de Cloudinary tras borrar el evento', {
      eventId: event.id,
      publicId,
    });
  } catch (error) {
    logger.debug('No se pudo limpiar el banner tras eliminar el evento (se ignora)', {
      eventId: event.id,
      publicId,
      error,
    });
  }
}
