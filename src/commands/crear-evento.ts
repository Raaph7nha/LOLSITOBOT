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
  const permisos = interaction.memberPermissions;
  const esPrivilegiado =
    (permisos?.has(PermissionFlagsBits.Administrator) ?? false) ||
    (permisos?.has(PermissionFlagsBits.ManageGuild) ?? false);
  if (!esPrivilegiado) {
    await interaction.reply({
      content: '⛔ Este comando es exclusivo de administradores y moderadores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const titulo = interaction.options.getString('titulo', true).trim();
  const descripcion = interaction.options.getString('descripcion')?.trim() || null;
  const inicioMs = parseEventDateTime(
    interaction.options.getString('fecha', true),
    interaction.options.getString('hora', true),
  );

  if (inicioMs === null) {
    await interaction.editReply({
      content:
        '❌ Fecha/hora no válida. Usa `fecha` como `DD/MM/YYYY` y `hora` como `HH:MM` (24 h, hora Colombia). Ejemplo: `20/12/2026` y `21:00`.',
    });
    return;
  }
  if (inicioMs <= Date.now()) {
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
  const canal = await context.client.channels.fetch(channelId).catch(() => null);
  if (!canal || !canal.isSendable()) {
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
  const [textoIA, resultadoBanner] = await Promise.all([
    descripcion === null
      ? generateEventCopy(context.config, {
          title: titulo,
          kindLabel: 'evento personalizado del servidor LIGOLEYEN',
          startsAtLabel: formatBogotaDateTime(inicioMs),
        })
      : Promise.resolve(null),
    getOrCreateEventBanner(context.config, { title: titulo, detail: descripcion }, context.database),
  ]);
  const descripcionFinal = descripcion ?? textoIA;

  // Pipeline unificado (Gemini → Cloudinary → caché Neon `event_banners`):
  // `url` = persistir solo la URL en custom_events (reutilizada en los
  // recordatorios); `attachment` = sin Cloudinary/subida fallida → adjunto
  // único en Discord; `none` = sin IA → publicar sin imagen.
  let bannerUrl: string | null = null;
  let bannerPublicId: string | null = null;
  if (resultadoBanner.kind === 'url') {
    bannerUrl = resultadoBanner.secureUrl;
    bannerPublicId = resultadoBanner.publicId;
  }

  // 1) Registro en Neon (custom_events).
  const eventId = await context.database.createCustomEvent({
    guildId: guild.id,
    channelId,
    title: titulo,
    description: descripcionFinal,
    startsAt: new Date(inicioMs).toISOString(),
    createdBy: interaction.user.id,
    bannerUrl,
    bannerPublicId,
  });

  // 2) Evento nativo de Discord (best effort: los fallos —p. ej. 50013— se
  //    toleran con WARN y el anuncio con botones se publica igualmente).
  //    External con ubicación «Discord LIGOLEYEN» y duración de 2 horas.
  const resultadoEvento = await createGuildScheduledEvent(guild, {
    name: titulo,
    startsAtMs: inicioMs,
    durationMinutes: DEFAULT_EVENT_DURATION_MINUTES,
    description: descripcionFinal,
    location: 'Discord LIGOLEYEN',
  });
  if (resultadoEvento) {
    await context.database.setCustomEventDiscordEventId(eventId, resultadoEvento.eventId);
  }

  // 3) Anuncio con botones de asistencia (✅ Voy / 🤔 Tal vez / ❌ Paso).
  const evento: CustomEvent = {
    id: eventId,
    guildId: guild.id,
    channelId,
    messageId: null,
    discordEventId: resultadoEvento?.eventId ?? null,
    title: titulo,
    description: descripcionFinal,
    startsAt: new Date(inicioMs).toISOString(),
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
  const embedAnuncio = buildCustomEventEmbed(evento, resultadoEvento?.url ?? null);
  const archivos: AttachmentBuilder[] = [];
  if (resultadoBanner.kind === 'attachment') {
    // Fallback (sin Cloudinary o con subida fallida): adjunto único en Discord.
    archivos.push(new AttachmentBuilder(resultadoBanner.buffer, { name: 'banner.png' }));
    embedAnuncio.setImage('attachment://banner.png');
  }
  const mensaje = await canal.send({
    embeds: [embedAnuncio],
    components: buildCustomEventComponents(eventId, false),
    ...(archivos.length > 0 ? { files: archivos } : {}),
  });
  await context.database.setCustomEventMessageId(eventId, mensaje.id);

  logger.info('Evento personalizado creado', {
    eventId,
    guildId: guild.id,
    channelId,
    startsAtMs: inicioMs,
    creatorId: interaction.user.id,
    discordEventId: resultadoEvento?.eventId ?? null,
    aiCopy: textoIA !== null,
    aiBanner: resultadoBanner.kind !== 'none',
    bannerUrl,
    bannerPublicId,
  });

  await interaction.editReply({
    content: [
      `✅ Evento **${titulo}** creado en <#${channelId}>. Inicio: **${formatBogotaDateTime(inicioMs)}** (hora Colombia).`,
      `📣 Anuncio publicado en <#${channelId}>: ${messageLink(guild.id, channelId, mensaje.id)}`,
      '⏰ Avisos automáticos 1 hora antes y al iniciar.',
      resultadoEvento ? `📅 Evento nativo de Discord: ${resultadoEvento.url}` : null,
      textoIA ? '✍️ Descripción épica generada con IA (Google AI Studio).' : null,
      resultadoBanner.kind === 'none'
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
function parseEventDateTime(fechaCruda: string, horaCruda: string): number | null {
  const fecha = DATE_PATTERN.exec(fechaCruda.trim());
  const partesHora = TIME_PATTERN.exec(horaCruda.trim());
  if (!fecha || !partesHora) return null;

  const dia = Number(fecha[1]);
  const mes = Number(fecha[2]);
  const anio = Number(fecha[3]);
  const hora = Number(partesHora[1]);
  const minuto = Number(partesHora[2]);
  if (mes < 1 || mes > 12 || dia < 1 || dia > 31 || hora > 23 || minuto > 59) {
    return null;
  }

  // Round-trip por parseBogotaDateTime: valida la fecha real del calendario
  // (30/02 → null) y la interpreta como hora de Colombia (UTC-5 fijo).
  const pad = (value: number): string => String(value).padStart(2, '0');
  return parseBogotaDateTime(
    `${anio}-${pad(mes)}-${pad(dia)} ${pad(hora)}:${pad(minuto)}`,
  );
}

export const command: SlashCommand = { data, execute };
