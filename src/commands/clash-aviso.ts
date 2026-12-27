import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { ClashEvent, ClashSignup } from '../types/app.js';
import {
  createGuildScheduledEvent,
  scheduledEventUrl,
} from '../services/discordEventService.js';
import {
  generateEventCopy,
} from '../services/geminiService.js';
import { getOrCreateEventBanner } from '../services/eventBannerService.js';
import { logger } from '../utils/logger.js';
import { messageLink } from '../utils/discord.js';
import { formatBogotaDateTime, parseBogotaDateTime } from '../utils/time.js';
import { escapeMarkdown } from '../utils/text.js';

/**
 * `/clash-aviso`: aviso de Clash en el hub de eventos (canal fijo) con botones
 * **Voy** / **Suplente** / **Paso**. Los recordatorios (24 h y 1 h antes, hora
 * America/Bogota) los envía el worker scheduler (job `clash`).
 * El aviso se publica SIEMPRE en el canal público de eventos
 * (#clash-torneos, `DEFAULT_EVENTS_CHANNEL_ID`; override solo por env
 * `EVENTS_CHANNEL_ID`) y ese `channel_id` se guarda en Neon, por lo que los
 * recordatorios salen por ahí también. La confirmación al admin es efímera e
 * incluye el enlace al mensaje publicado y al evento nativo.
 *
 * Con Google AI Studio configurado (`GEMINI_API_KEY`) además genera una
 * descripción corta y épica cuando `descripcion` viene vacía y un banner
 * horizontal oscura/neón vía el pipeline unificado `getOrCreateEventBanner`
 * (Gemini → Cloudinary → caché `event_banners`). La URL queda en
 * `clash_events.banner_url` y se reutiliza en los recordatorios 24 h / 1 h del
 * scheduler. Todo es best effort y con logs `[banner] …` en consola: ante
 * cuota/billing (403/429), timeout (>12 s) o falta de credenciales de
 * Cloudinary (fallback: adjunto único) el aviso se publica igual.
 */
export const data = new SlashCommandBuilder()
  .setName('clash-aviso')
  .setDescription('(Admins) Crea un aviso de Clash con inscripción Voy/Suplente en el hub de eventos')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addStringOption((option) =>
    option
      .setName('titulo')
      .setDescription('Título del clash (p. ej. "Clash de amigos — Sábado")')
      .setRequired(true)
      .setMaxLength(100),
  )
  .addStringOption((option) =>
    option
      .setName('inicio')
      .setDescription('Inicio en hora Colombia: AAAA-MM-DD HH:MM (o ISO con zona)')
      .setRequired(true),
  )
  .addStringOption((option) =>
    option
      .setName('descripcion')
      .setDescription('Detalles: formato, horario interno, notas…')
      .setMaxLength(500),
  )
  .addChannelOption((option) =>
    option
      .setName('canal')
      .setDescription('Canal de voz del clash (el evento nativo de Discord será de tipo Voice)')
      .addChannelTypes(ChannelType.GuildVoice)
      .setRequired(false),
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
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({
      content: 'Este comando es exclusivo de administradores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const titulo = interaction.options.getString('titulo', true).trim();
  const descripcion = interaction.options.getString('descripcion')?.trim() || null;
  const inicioRaw = interaction.options.getString('inicio', true);
  const inicioMs = parseBogotaDateTime(inicioRaw);

  if (inicioMs === null) {
    await interaction.editReply({
      content:
        '❌ No entendí la fecha de inicio. Usa el formato `AAAA-MM-DD HH:MM` en hora Colombia (p. ej. `2026-12-20 21:00`).',
    });
    return;
  }
  if (inicioMs <= Date.now()) {
    await interaction.editReply({
      content: '❌ El inicio debe ser en el futuro. Revisa la fecha/hora (hora Colombia).',
    });
    return;
  }

  // Canal del aviso: SIEMPRE el canal público fijo de eventos
  // (#clash-torneos, DEFAULT_EVENTS_CHANNEL_ID; override solo por env
  // EVENTS_CHANNEL_ID). Ese mismo channel_id se guarda en clash_events para
  // los recordatorios 24 h / 1 h del scheduler.
  const hubChannelId = context.config.eventsChannelId;
  const canal = await context.client.channels.fetch(hubChannelId).catch(() => null);
  if (!canal || !canal.isSendable()) {
    await interaction.editReply({
      content: `❌ No puedo publicar en el hub de eventos (<#${hubChannelId}>). Revisa que el bot tenga acceso al canal.`,
    });
    return;
  }

  // IA (Google AI Studio, opcional): descripción épica si `descripcion` viene
  // vacía y banner para el aviso del clash. El banner usa el pipeline unificado
  // (Gemini → Cloudinary → caché `event_banners`) con logs `[banner] …` de
  // diagnóstico. Best effort y en paralelo: ante cualquier fallo (sin API key,
  // cuota 403/429, timeout >12 s) el aviso se publica igual, sin IA.
  const [textoIA, resultadoBanner] = await Promise.all([
    descripcion === null
      ? generateEventCopy(context.config, {
          title: titulo,
          kindLabel: 'Clash del servidor LIGOLEYEN',
          startsAtLabel: formatBogotaDateTime(inicioMs),
        })
      : Promise.resolve(null),
    getOrCreateEventBanner(context.config, { title: titulo, detail: descripcion }, context.database),
  ]);
  const descripcionFinal = descripcion ?? textoIA;

  // URL del banner hostado: se persiste en clash_events para reutilizarla en
  // los recordatorios 24 h / 1 h (sin nuevas llamadas a Gemini/Cloudinary).
  let bannerUrl: string | null = null;
  let bannerPublicId: string | null = null;
  if (resultadoBanner.kind === 'url') {
    bannerUrl = resultadoBanner.secureUrl;
    bannerPublicId = resultadoBanner.publicId;
  }

  const eventId = await context.database.createClashEvent({
    title: titulo,
    description: descripcionFinal,
    channelId: hubChannelId,
    startsAt: new Date(inicioMs).toISOString(),
    createdBy: interaction.user.id,
    bannerUrl,
    bannerPublicId,
  });

  // Evento nativo de Discord (best effort: 50013/10070 u otros fallos se
  // toleran con WARN y el aviso con botones se publica igualmente). Si se
  // pasó un canal de voz válido se crea como `Voice`; si no, `External` con
  // ubicación descriptiva. El id queda en `clash_events.discord_event_id`.
  const canalVoz = interaction.options.getChannel('canal');
  const resultadoEvento = await createGuildScheduledEvent(guild, {
    name: titulo,
    startsAtMs: inicioMs,
    description: descripcionFinal,
    voiceChannelId: canalVoz?.id ?? null,
    location: `LoL Friends · hub <#${hubChannelId}>`,
  });
  if (resultadoEvento) {
    await context.database.setClashEventDiscordEventId(eventId, resultadoEvento.eventId);
  }

  const embedClash = buildClashEmbed(
    {
      id: eventId,
      title: titulo,
      description: descripcionFinal,
      channelId: hubChannelId,
      messageId: null,
      startsAt: new Date(inicioMs).toISOString(),
      createdBy: interaction.user.id,
      status: 'abierto',
      reminder24hSent: false,
      reminder1hSent: false,
      createdAt: new Date().toISOString(),
      discordEventId: resultadoEvento?.eventId ?? null,
      bannerUrl,
      bannerPublicId,
    },
    [],
    resultadoEvento?.url ?? null,
  );

  const archivos: AttachmentBuilder[] = [];
  if (resultadoBanner.kind === 'attachment') {
    // Fallback (sin credenciales de Cloudinary o subida fallida): adjuntar el
    // buffer por única vez en Discord.
    archivos.push(new AttachmentBuilder(resultadoBanner.buffer, { name: 'banner.png' }));
    embedClash.setImage('attachment://banner.png');
  }
  const mensaje = await canal.send({
    embeds: [embedClash],
    components: buildClashButtons(eventId),
    ...(archivos.length > 0 ? { files: archivos } : {}),
  });
  await context.database.setClashEventMessageId(eventId, mensaje.id);

  await interaction.editReply({
    content: [
      `✅ Aviso de Clash creado en <#${hubChannelId}>. Inicio: **${formatBogotaDateTime(inicioMs)}** (hora Colombia). Recordatorios automáticos 24 h y 1 h antes.`,
      `📣 Anuncio publicado en <#${hubChannelId}>: ${messageLink(guild.id, hubChannelId, mensaje.id)}`,
      resultadoEvento
        ? `📅 Evento nativo de Discord: ${resultadoEvento.url}`
        : null,
      textoIA ? '✍️ Descripción épica generada con IA (Google AI Studio).' : null,
      resultadoBanner.kind !== 'none'
        ? bannerUrl
          ? '🎨 Banner del clash subido a Cloudinary (URL guardada en Neon).'
          : '🎨 Banner del clash generado con IA (adjunto único en Discord).'
        : null,
    ]
      .filter(Boolean)
      .join('\n'),
  });
}

// ── Embed + botones ─────────────────────────────────────────────────────────

export function buildClashEmbed(
  evento: ClashEvent,
  inscripciones: readonly ClashSignup[],
  urlEvento?: string | null,
): EmbedBuilder {
  const titulares = inscripciones.filter((signup) => signup.role === 'voy');
  const suplentes = inscripciones.filter((signup) => signup.role === 'suplente');

  const lineas = [
    `🕘 **Inicio:** ${formatBogotaDateTime(Date.parse(evento.startsAt))} (hora Colombia)`,
  ];
  if (urlEvento) {
    lineas.push(`📅 **Evento de Discord:** ${urlEvento}`);
  }
  if (evento.description) {
    lineas.push(`📝 ${escapeMarkdown(evento.description)}`);
  }
  lineas.push('');
  lineas.push(`✅ **Titulares (${titulares.length})**`);
  lineas.push(
    titulares.length > 0
      ? titulares.map((signup) => `• <@${signup.discordId}>`).join('\n')
      : '_Nadie apuntado todavía. ¡Sé el primero con **Voy**!_',
  );
  lineas.push('');
  lineas.push(`🔄 **Suplentes (${suplentes.length})**`);
  lineas.push(
    suplentes.length > 0
      ? suplentes.map((signup) => `• <@${signup.discordId}>`).join('\n')
      : '_Sin suplentes por ahora._',
  );

  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(`⚔️ ${evento.title}`)
    .setDescription(lineas.join('\n'))
    .setFooter({ text: `Clash #${evento.id} · Apúntate con los botones` })
    .setTimestamp(new Date(evento.startsAt));
  if (evento.status === 'cerrado') embed.setColor(COLORS.neutral);
  // Banner IA hostado en Cloudinary (clash_events.banner_url): se reutiliza en
  // el aviso inicial, en cada repintado por botones y en los recordatorios.
  if (evento.bannerUrl) embed.setImage(evento.bannerUrl);
  return embed;
}

function buildClashButtons(eventId: number): ActionRowBuilder<ButtonBuilder>[] {
  const row = (customId: string, etiqueta: string, emoji: string, style: ButtonStyle) =>
    new ButtonBuilder()
      .setCustomId(`clash:${customId}:${eventId}`)
      .setLabel(etiqueta)
      .setEmoji(emoji)
      .setStyle(style);

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      row('voy', 'Voy', '✅', ButtonStyle.Success),
      row('suplente', 'Suplente', '🔄', ButtonStyle.Secondary),
      row('paso', 'Paso', '🚪', ButtonStyle.Danger),
    ),
  ];
}

// ── Botones Voy / Suplente / Paso ───────────────────────────────────────────

/** Enrutador de los botones `clash:voy:<id>`, `clash:suplente:<id>`, `clash:paso:<id>`. */
export async function handleClashButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  const [, accion, textoId] = interaction.customId.split(':');
  const eventId = Number(textoId);
  if (!Number.isInteger(eventId) || eventId <= 0) {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  const evento = await context.database.getClashEvent(eventId);
  if (!evento || evento.status === 'cerrado') {
    await interaction.reply({
      content: '⚠️ Este aviso de Clash ya no está activo (cerrado o inexistente).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const idUsuario = interaction.user.id;
  if (accion === 'paso') {
    await context.database.removeClashSignup(eventId, idUsuario);
    await refreshClashEmbed(context, evento, interaction.guild);
    await interaction.reply({
      content: '🚪 Has salido del clash. Si cambias de opinión, vuelve a apuntarte.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (accion !== 'voy' && accion !== 'suplente') {
    await interaction.reply({ content: 'Botón no reconocido.', flags: MessageFlags.Ephemeral });
    return;
  }

  await context.database.upsertClashSignup(eventId, idUsuario, accion);
  await refreshClashEmbed(context, evento, interaction.guild);
  await interaction.reply({
    content:
      accion === 'voy'
        ? '✅ ¡Anotado como **titular**! Te recordaremos 24 h y 1 h antes del clash.'
        : '🔄 Anotado como **suplente**. Entrarás si alguien no puede.',
    flags: MessageFlags.Ephemeral,
  });
}

/** Vuelve a pintar el embed del aviso en el hub tras un cambio de inscripciones. */
async function refreshClashEmbed(
  context: BotContext,
  evento: ClashEvent,
  guild: Guild | null,
): Promise<void> {
  if (!evento.messageId) return;
  try {
    const canal = await context.client.channels.fetch(evento.channelId);
    if (!canal || !canal.isTextBased()) return;
    const mensaje = await canal.messages.fetch(evento.messageId);
    const inscripciones = await context.database.listClashSignups(evento.id);
    const urlEvento =
      evento.discordEventId && guild
        ? scheduledEventUrl(guild.id, evento.discordEventId)
        : null;
    await mensaje.edit({
      embeds: [buildClashEmbed(evento, inscripciones, urlEvento)],
      components: buildClashButtons(evento.id),
    });
  } catch (error) {
    logger.warn('No se pudo actualizar el embed del clash', { eventId: evento.id, error });
  }
}

export const command: SlashCommand = { data, execute };
