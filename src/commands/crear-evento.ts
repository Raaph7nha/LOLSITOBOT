import {
  AttachmentBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { createGuildScheduledEvent } from '../services/discordEventService.js';
import {
  buildCustomEventComponents,
  buildCustomEventEmbed,
} from '../services/customEventService.js';
import {
  generateEventCopy,
} from '../services/geminiService.js';
import { getOrCreateEventBanner } from '../services/eventBannerService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { CustomEvent } from '../types/app.js';
import { messageLink } from '../utils/discord.js';
import { formatBogotaDateTime, parseBogotaDateTime } from '../utils/time.js';
import { logger } from '../utils/logger.js';

/** Duración por defecto del evento nativo de Discord: 2 horas (minutos). */
const DEFAULT_EVENT_DURATION_MINUTES = 120;

/** Formatos esperados: `DD/MM/YYYY` y `HH:MM` (24 h). */
const DATE_PATTERN = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const TIME_PATTERN = /^(\d{1,2}):(\d{2})$/;

/**
 * `/crear-evento` (admins/mods): evento personalizado de cualquier tipo (ARAM
 * con amigos, personalizadas, otros juegos, watch party…). Crea el evento
 * nativo de Discord (`External`, 2 h, ubicación «Discord LIGOLEYEN») y publica
 * el anuncio con botones ✅ Voy / 🤔 Tal vez / ❌ Paso SIEMPRE en el canal
 * público de eventos (#clash-torneos, `DEFAULT_EVENTS_CHANNEL_ID`; override
 * solo por env `EVENTS_CHANNEL_ID`), aunque el comando se invoque desde otro
 * canal. El `channel_id` guardado en Neon hace que los recordatorios (1 h
 * antes y al inicio) salgan por ahí también. La confirmación al admin es
 * efímera e incluye el enlace al mensaje publicado y al evento nativo.
 *
 * Con Google AI Studio configurado (`GEMINI_API_KEY`) además genera una
 * descripción corta y épica cuando `descripcion` viene vacía y un banner
 * horizontal oscura/neón vía el pipeline unificado `getOrCreateEventBanner`
 * (Gemini → Cloudinary → caché `event_banners`), guardando en Neon únicamente
 * su URL (`custom_events.banner_url`), reutilizada en los recordatorios de
 * 1 h antes y de inicio. Todo es best effort, con logs `[banner] …` explícitos
 * en consola: sin API key de IA, sin credenciales de Cloudinary (fallback:
 * adjunto único en Discord), o ante errores de cuota/billing (403/429) o
 * timeout, el evento se publica igual.
 */
export const data = new SlashCommandBuilder()
  .setName('crear-evento')
  .setDescription(
    '(Admins/Mods) Crea un evento personalizado con evento nativo de Discord y botones Voy/Tal vez',
  )
  .addStringOption((option) =>
    option
      .setName('titulo')
      .setDescription('Título del evento (p. ej. "ARAM con amigos", "Watch party")')
      .setRequired(true)
      .setMaxLength(100),
  )
  .addStringOption((option) =>
    option
      .setName('fecha')
      .setDescription('Fecha DD/MM/YYYY (hora Colombia)')
      .setRequired(true),
  )
  .addStringOption((option) =>
    option
      .setName('hora')
      .setDescription('Hora de inicio HH:MM (24 h, America/Bogota)')
      .setRequired(true),
  )
  .addStringOption((option) =>
    option
      .setName('descripcion')
      .setDescription('Detalles: formato, notas, otro juego…')
      .setMaxLength(500),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'Este comando solo puede usarse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Solo administradores o moderadores (ManageGuild).
  const permissions = interaction.memberPermissions;
  const isPrivileged =
    (permissions?.has(PermissionFlagsBits.Administrator) ?? false) ||
    (permissions?.has(PermissionFlagsBits.ManageGuild) ?? false);
  if (!isPrivileged) {
    await interaction.reply({
      content: '⛔ Este comando es exclusivo de administradores y moderadores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const title = interaction.options.getString('titulo', true).trim();
  const description = interaction.options.getString('descripcion')?.trim() || null;
  const startsMs = parseEventDateTime(
    interaction.options.getString('fecha', true),
    interaction.options.getString('hora', true),
  );

  if (startsMs === null) {
    await interaction.editReply({
      content:
        '❌ Fecha/hora no válida. Usa `fecha` como `DD/MM/YYYY` y `hora` como `HH:MM` (24 h, hora Colombia). Ejemplo: `20/12/2026` y `21:00`.',
    });
    return;
  }
  if (startsMs <= Date.now()) {
    await interaction.editReply({
      content: '❌ El evento debe ser en el futuro. Revisa la fecha/hora (hora Colombia).',
    });
    return;
  }

  // Canal del anuncio: SIEMPRE el canal público fijo de eventos
  // (#clash-torneos, DEFAULT_EVENTS_CHANNEL_ID; override solo por env
  // EVENTS_CHANNEL_ID), aunque el comando se invoque desde un canal privado.
  // El mismo channel_id se guarda en Neon para los recordatorios.
  const channelId = context.config.eventsChannelId;
  const channel = await context.client.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isSendable()) {
    await interaction.editReply({
      content: `❌ No puedo publicar en <#${channelId}>. Revisa que el bot tenga acceso al canal.`,
    });
    return;
  }

  // IA (Google AI Studio, opcional): descripción épica si el admin dejó
  // `descripcion` vacía y banner horizontal con estética oscura/neón de
  // LIGOLEYEN. El banner usa el pipeline unificado `getOrCreateEventBanner`
  // (Gemini → Cloudinary → caché `event_banners`) con logs `[banner] …` de
  // diagnóstico. Ambas son best effort y corren en paralelo: sin
  // GEMINI_API_KEY, o ante errores de cuota/billing (403/429) o timeout
  // (>12 s), el evento se publica igual, sin IA.
  const [aiCopy, bannerOutcome] = await Promise.all([
    description === null
      ? generateEventCopy(context.config, {
          title,
          kindLabel: 'evento personalizado del servidor LIGOLEYEN',
          startsAtLabel: formatBogotaDateTime(startsMs),
        })
      : Promise.resolve(null),
    getOrCreateEventBanner(context.config, { title, detail: description }, context.database),
  ]);
  const finalDescription = description ?? aiCopy;

  // Pipeline unificado (Gemini → Cloudinary → caché Neon `event_banners`):
  // `url` = persistir solo la URL en custom_events (reutilizada en los
  // recordatorios); `attachment` = sin Cloudinary/subida fallida → adjunto
  // único en Discord; `none` = sin IA → publicar sin imagen.
  let bannerUrl: string | null = null;
  let bannerPublicId: string | null = null;
  if (bannerOutcome.kind === 'url') {
    bannerUrl = bannerOutcome.secureUrl;
    bannerPublicId = bannerOutcome.publicId;
  }

  // 1) Registro en Neon (custom_events).
  const eventId = await context.database.createCustomEvent({
    guildId: guild.id,
    channelId,
    title,
    description: finalDescription,
    startsAt: new Date(startsMs).toISOString(),
    createdBy: interaction.user.id,
    bannerUrl,
    bannerPublicId,
  });

  // 2) Evento nativo de Discord (best effort: los fallos —p. ej. 50013— se
  //    toleran con WARN y el anuncio con botones se publica igualmente).
  //    External con ubicación «Discord LIGOLEYEN» y duración de 2 horas.
  const eventResult = await createGuildScheduledEvent(guild, {
    name: title,
    startsAtMs: startsMs,
    durationMinutes: DEFAULT_EVENT_DURATION_MINUTES,
    description: finalDescription,
    location: 'Discord LIGOLEYEN',
  });
  if (eventResult) {
    await context.database.setCustomEventDiscordEventId(eventId, eventResult.eventId);
  }

  // 3) Anuncio con botones de asistencia (✅ Voy / 🤔 Tal vez / ❌ Paso).
  const event: CustomEvent = {
    id: eventId,
    guildId: guild.id,
    channelId,
    messageId: null,
    discordEventId: eventResult?.eventId ?? null,
    title,
    description: finalDescription,
    startsAt: new Date(startsMs).toISOString(),
    createdBy: interaction.user.id,
    goingIds: [],
    maybeIds: [],
    reminded1hAt: null,
    startedAnnouncedAt: null,
    status: 'scheduled',
    createdAt: new Date().toISOString(),
    bannerUrl,
    bannerPublicId,
  };
  const announcementEmbed = buildCustomEventEmbed(event, eventResult?.url ?? null);
  const files: AttachmentBuilder[] = [];
  if (bannerOutcome.kind === 'attachment') {
    // Fallback (sin Cloudinary o con subida fallida): adjunto único en Discord.
    files.push(new AttachmentBuilder(bannerOutcome.buffer, { name: 'banner.png' }));
    announcementEmbed.setImage('attachment://banner.png');
  }
  const message = await channel.send({
    embeds: [announcementEmbed],
    components: buildCustomEventComponents(eventId, false),
    ...(files.length > 0 ? { files } : {}),
  });
  await context.database.setCustomEventMessageId(eventId, message.id);

  logger.info('Evento personalizado creado', {
    eventId,
    guildId: guild.id,
    channelId,
    startsAtMs: startsMs,
    creatorId: interaction.user.id,
    discordEventId: eventResult?.eventId ?? null,
    aiCopy: aiCopy !== null,
    aiBanner: bannerOutcome.kind !== 'none',
    bannerUrl,
    bannerPublicId,
  });

  await interaction.editReply({
    content: [
      `✅ Evento **${title}** creado en <#${channelId}>. Inicio: **${formatBogotaDateTime(startsMs)}** (hora Colombia).`,
      `📣 Anuncio publicado en <#${channelId}>: ${messageLink(guild.id, channelId, message.id)}`,
      '⏰ Avisos automáticos 1 hora antes y al iniciar.',
      eventResult ? `📅 Evento nativo de Discord: ${eventResult.url}` : null,
      aiCopy ? '✍️ Descripción épica generada con IA (Google AI Studio).' : null,
      bannerOutcome.kind === 'none'
        ? null
        : bannerUrl
          ? '🎨 Banner IA subido a Cloudinary (URL guardada en Neon).'
          : '🎨 Banner del evento generado con IA (adjunto único en Discord).',
    ]
      .filter((line): line is string => line !== null)
      .join('\n'),
  });
}

/**
 * `DD/MM/YYYY` + `HH:MM` → epoch ms en America/Bogota. Devuelve null si el
 * formato no es válido o la fecha no existe en el calendario (p. ej. 30/02).
 */
function parseEventDateTime(dateRaw: string, timeRaw: string): number | null {
  const date = DATE_PATTERN.exec(dateRaw.trim());
  const time = TIME_PATTERN.exec(timeRaw.trim());
  if (!date || !time) return null;

  const day = Number(date[1]);
  const month = Number(date[2]);
  const year = Number(date[3]);
  const hour = Number(time[1]);
  const minute = Number(time[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }

  // Round-trip por parseBogotaDateTime: valida la fecha real del calendario
  // (30/02 → null) y la interpreta como hora de Colombia (UTC-5 fijo).
  const pad = (value: number): string => String(value).padStart(2, '0');
  return parseBogotaDateTime(
    `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`,
  );
}

export const command: SlashCommand = { data, execute };
