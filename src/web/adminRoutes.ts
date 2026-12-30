import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AttachmentBuilder,
  ChannelType,
  EmbedBuilder,
  WebhookClient,
  type Client,
  type GuildTextBasedChannel,
} from 'discord.js';
import { logger } from '../utils/logger.js';
import type { BotContext } from '../types/bot.js';
import type { TeamLobbyService } from '../services/teamLobbyService.js';
import {
  buildPanelVinculacionButtons,
  buildPanelVinculacionEmbed,
} from '../services/panelVinculacionService.js';
import { syncUserRoles } from '../services/roleSyncService.js';
import { syncValorantUserRoles } from '../services/valorant/valorantRoleService.js';
import type { WebContext } from './context.js';
import { requireSession } from './guards.js';
import { HttpError, readJsonBody, sendJson } from './http.js';

/**
 * API protegida del panel de administración `/admin` del portal web
 * (rutas `/api/admin/discord/*`).
 *
 * Seguridad:
 * - Todas las rutas exigen una sesión web válida (`requireSession`) cuyo
 *   `sub` pertenezca a `DISCORD_ADMIN_IDS`, o bien el header
 *   `X-Admin-Token` igual a `ADMIN_API_TOKEN` (integraciones). Sin admins
 *   configurados, todo responde 503.
 * - El `channelId` destino debe pertenecer al guild configurado
 *   (`DISCORD_GUILD_ID`) y ser un canal de texto/anuncios publicable.
 * - TODA publicación/edición lleva `allowedMentions: { parse: [] }`: nunca se
 *   resuelven @everyone/@here ni pings de usuario/rol. Si el contenido
 *   incluye `@everyone`/`@here` literal se rechaza con 400 (las menciones
 *   explícitas `<#id>`/`<@&id>` se permiten solo como texto controlado).
 * - Cada publicación/edición/eliminación/acción queda auditada en
 *   `admin_discord_messages` + `admin_audit_logs` (Neon).
 */

/** Límite del body de publicaciones admin (imágenes base64 de hasta 8 MB). */
const ADMIN_MAX_BODY_BYTES = 11 * 1024 * 1024;

/** Tamaño máximo de imagen adjunta (8 MB, límite estándar de Discord). */
const ADMIN_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** Actor autenticado en el panel de administración. */
export interface AdminActor {
  /** Discord id del admin (o `admin-token` si entró por `X-Admin-Token`). */
  id: string;
  /** Nombre legible para logs/auditoría. */
  nombre: string;
  /** true si la autenticación fue por token de servicio (`ADMIN_API_TOKEN`). */
  viaToken: boolean;
}

/** ¿Token de administración válido (comparación en tiempo constante)? */
function tokenAdminValido(configurado: string | null, recibido: string | undefined): boolean {
  if (!configurado || typeof recibido !== 'string' || !recibido) return false;
  const esperado = Buffer.from(configurado, 'utf8');
  const actual = Buffer.from(recibido.trim(), 'utf8');
  if (esperado.length !== actual.length) return false;
  return timingSafeEqual(esperado, actual);
}

/**
 * Guard del panel de administración: sesión web de un miembro de
 * `DISCORD_ADMIN_IDS` o header `X-Admin-Token` con `ADMIN_API_TOKEN`. Lanza
 * 401/403/503 según el caso.
 */
export function requireAdmin(ctx: WebContext, req: IncomingMessage): AdminActor {
  if (ctx.config.adminIds.length === 0 && !ctx.config.adminApiToken) {
    throw new HttpError(
      503,
      'admin_not_configured',
      'El panel de administración no está configurado (DISCORD_ADMIN_IDS).',
    );
  }

  // Respaldo para integraciones: token de administración por header.
  const headerToken = req.headers['x-admin-token'];
  if (tokenAdminValido(ctx.config.adminApiToken, Array.isArray(headerToken) ? headerToken[0] : headerToken)) {
    return { id: 'admin-token', nombre: 'Token de administración', viaToken: true };
  }

  const session = requireSession(ctx, req);
  if (!ctx.config.adminIds.includes(session.sub)) {
    throw new HttpError(403, 'forbidden', 'Tu cuenta no está autorizada para el panel de administración.');
  }
  return { id: session.sub, nombre: session.username || session.sub, viaToken: false };
}

// ── Validaciones puras (reutilizables y testeables) ─────────────────────────

/** Menciones masivas prohibidas en cualquier contenido del panel. */
const MENCIONES_PROHIBIDAS = ['@everyone', '@here'] as const;

/**
 * Detecta menciones peligrosas (`@everyone`/`@here`, case-insensitive) en un
 * texto. Devuelve la lista de encontradas (vacía = contenido limpio).
 */
export function detectarMencionesPeligrosas(texto: string): string[] {
  const lower = texto.toLowerCase();
  return MENCIONES_PROHIBIDAS.filter((mencion) => lower.includes(mencion));
}

/**
 * Normaliza un color de embed a entero 24 bits: acepta `#RRGGBB`, `RRGGBB` o
 * un número entre 0 y 0xFFFFFF. null si el valor no es un color válido.
 */
export function normalizarColorEmbed(valor: unknown): number | null {
  if (typeof valor === 'number' && Number.isInteger(valor) && valor >= 0 && valor <= 0xffffff) {
    return valor;
  }
  if (typeof valor !== 'string') return null;
  const limpio = valor.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(limpio)) return null;
  return Number.parseInt(limpio, 16);
}

/** Resultado de una imagen base64 lista para adjuntar (`AttachmentBuilder`). */
export interface ImagenAdjunta {
  buffer: Buffer;
  nombreArchivo: string;
}

/**
 * Convierte un data URL de imagen (`data:image/png;base64,...`) en un buffer
 * listo para `AttachmentBuilder`. Acepta png/jpeg/jpg/gif/webp; rechaza
 * cualquier otro esquema y datos que superen 8 MB. null si es inválida.
 */
export function parsearImagenBase64(valor: unknown): ImagenAdjunta | null {
  if (typeof valor !== 'string') return null;
  const coincide = /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    valor.trim(),
  );
  if (!coincide) return null;
  const tipo = (coincide[1] ?? '').toLowerCase();
  const extension = tipo === 'jpeg' ? 'jpg' : tipo;
  let buffer: Buffer;
  try {
    buffer = Buffer.from((coincide[2] ?? '').replace(/\s+/g, ''), 'base64');
  } catch {
    return null;
  }
  if (buffer.length === 0 || buffer.length > ADMIN_MAX_IMAGE_BYTES) return null;
  return { buffer, nombreArchivo: `imagen.${extension}` };
}

/** ¿La URL es válida para imágenes de embed (solo `https://`)? */
export function esUrlImagenValida(valor: unknown): boolean {
  return typeof valor === 'string' && /^https:\/\//i.test(valor.trim());
}

/** ¿El customId/ID es un snowflake de Discord? */
export function esSnowflake(valor: unknown): valor is string {
  return typeof valor === 'string' && /^\d{17,20}$/.test(valor);
}

/** ¿La URL es un webhook válido de Discord? */
export function esWebhookUrlValida(valor: unknown): boolean {
  return (
    typeof valor === 'string' &&
    /^https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\/\d+\//i.test(valor.trim())
  );
}

// ── Validación del canal destino ─────────────────────────────────────────────

/** Canal de texto/anuncios del guild del bot, listo para publicar. */
export type CanalPublicable = GuildTextBasedChannel;

/**
 * Resuelve y valida el canal destino: debe existir, pertenecer al guild
 * configurado (`DISCORD_GUILD_ID`) y ser un canal de texto o de anuncios.
 */
export async function obtenerCanalPublicable(
  ctx: WebContext & { client: Client },
  channelId: string,
): Promise<CanalPublicable> {
  const guild = await ctx.client.guilds.fetch(ctx.config.discordGuildId);
  const canal = await guild.channels.fetch(channelId).catch(() => null);
  if (!canal) {
    throw new HttpError(404, 'canal_no_encontrado', 'El canal destino no existe en el servidor.');
  }
  if (canal.type !== ChannelType.GuildText && canal.type !== ChannelType.GuildAnnouncement) {
    throw new HttpError(
      400,
      'canal_no_publicable',
      'El destino debe ser un canal de texto o de anuncios del servidor.',
    );
  }
  return canal;
}

// ── Payload del mensaje (embed + contenido) ──────────────────────────────────

/** Campo individual del embed (`fields` dinámicos del constructor web). */
export interface CampoEmbedAdmin {
  name: string;
  value: string;
  inline: boolean;
}

/** Embed normalizado del payload del constructor web. */
export interface EmbedAdminNormalizado {
  title: string | null;
  description: string | null;
  /** Color en entero 24 bits (null = color por defecto de Discord). */
  color: number | null;
  url: string | null;
  thumbnailUrl: string | null;
  imageUrl: string | null;
  footerText: string | null;
  fields: CampoEmbedAdmin[];
  /** true si la imagen principal vino como archivo (no es recargable como URL). */
  imagenPrincipalSubida: boolean;
  /** true si la miniatura vino como archivo (no es recargable como URL). */
  miniaturaSubida: boolean;
}

/** Error de validación del body con mensaje claro para la UI. */
function validarCadena(
  valor: unknown,
  campo: string,
  maximo: number,
  obligatorio = false,
): string | null {
  if (valor === undefined || valor === null || valor === '') {
    if (obligatorio) throw new HttpError(400, 'campo_requerido', `Falta el campo "${campo}".`);
    return null;
  }
  if (typeof valor !== 'string') {
    throw new HttpError(400, 'campo_invalido', `El campo "${campo}" debe ser texto.`);
  }
  const limpio = valor.trim();
  if (!limpio) return obligatorio ? null : null;
  if (limpio.length > maximo) {
    throw new HttpError(
      400,
      'campo_demasiado_largo',
      `El campo "${campo}" supera el límite de ${maximo} caracteres.`,
    );
  }
  return limpio;
}

/**
 * Valida y normaliza el bloque `embed` del body. Lanza `HttpError` 400 ante
 * campos inválidos (títulos/descripciones/fields demasiado largos, colores o
 * URLs no válidas).
 */
export function normalizarEmbedAdmin(bruto: unknown): EmbedAdminNormalizado | null {
  if (bruto === undefined || bruto === null) return null;
  if (typeof bruto !== 'object' || Array.isArray(bruto)) {
    throw new HttpError(400, 'embed_invalido', 'El bloque "embed" debe ser un objeto.');
  }
  const datos = bruto as Record<string, unknown>;

  const title = validarCadena(datos.title, 'title', 256);
  const description = validarCadena(datos.description, 'description', 4096);
  const url = validarCadena(datos.url, 'url', 512);
  if (url !== null && !esUrlImagenValida(url)) {
    throw new HttpError(400, 'url_invalida', 'La URL del embed debe empezar por https://');
  }

  let color: number | null = null;
  if (datos.color !== undefined && datos.color !== null && datos.color !== '') {
    color = normalizarColorEmbed(datos.color);
    if (color === null) {
      throw new HttpError(400, 'color_invalido', 'El color debe ser un hex (#RRGGBB) o un entero 24 bits.');
    }
  }

  const thumbnailUrl = validarCadena(datos.thumbnailUrl, 'thumbnailUrl', 512);
  if (thumbnailUrl !== null && !esUrlImagenValida(thumbnailUrl)) {
    throw new HttpError(
      400,
      'url_invalida',
      'La URL de la miniatura debe empezar por https://',
    );
  }
  const imageUrl = validarCadena(datos.imageUrl, 'imageUrl', 512);
  if (imageUrl !== null && !esUrlImagenValida(imageUrl)) {
    throw new HttpError(400, 'url_invalida', 'La URL de la imagen debe empezar por https://');
  }

  const footerText = validarCadena(datos.footerText, 'footerText', 256);

  let fields: CampoEmbedAdmin[] = [];
  if (datos.fields !== undefined && datos.fields !== null) {
    if (!Array.isArray(datos.fields)) {
      throw new HttpError(400, 'fields_invalidos', 'El bloque "fields" debe ser una lista.');
    }
    if (datos.fields.length > 25) {
      throw new HttpError(400, 'fields_demasiados', 'Un embed admite máximo 25 fields.');
    }
    fields = datos.fields.map((campoBruto, indice) => {
      if (!campoBruto || typeof campoBruto !== 'object' || Array.isArray(campoBruto)) {
        throw new HttpError(400, 'field_invalido', `El field #${indice + 1} debe ser un objeto.`);
      }
      const campo = campoBruto as Record<string, unknown>;
      const name = validarCadena(campo.name, `fields[${indice}].name`, 256, true);
      const value = validarCadena(campo.value, `fields[${indice}].value`, 1024, true);
      return {
        name: name ?? '—',
        value: value ?? '—',
        inline: campo.inline === true,
      };
    });
  }

  return {
    title,
    description,
    color,
    url,
    thumbnailUrl,
    imageUrl,
    footerText,
    fields,
    imagenPrincipalSubida: false,
    miniaturaSubida: false,
  };
}

/**
 * Construye el `EmbedBuilder` final a partir del payload normalizado, adjuntando
 * las imágenes subidas como archivos (`attachment://`). Devuelve el embed y la
 * lista de adjuntos (vacía si todo viene por URL).
 */
export function construirEmbedAdmin(
  embed: EmbedAdminNormalizado,
  imagenPrincipal: ImagenAdjunta | null,
  miniatura: ImagenAdjunta | null,
): { embed: EmbedBuilder; archivos: AttachmentBuilder[] } {
  const archivos: AttachmentBuilder[] = [];
  const builder = new EmbedBuilder();

  if (embed.title !== null) builder.setTitle(embed.title);
  if (embed.description !== null) builder.setDescription(embed.description);
  if (embed.color !== null) builder.setColor(embed.color);
  if (embed.url !== null) builder.setURL(embed.url);
  if (embed.footerText !== null) builder.setFooter({ text: embed.footerText });
  if (embed.fields.length > 0) {
    builder.addFields(
      embed.fields.map((campo) => ({ name: campo.name, value: campo.value, inline: campo.inline })),
    );
  }

  // Imagen principal: archivo subido (attachment) o URL https.
  if (imagenPrincipal !== null) {
    archivos.push(new AttachmentBuilder(imagenPrincipal.buffer, { name: imagenPrincipal.nombreArchivo }));
    builder.setImage(`attachment://${imagenPrincipal.nombreArchivo}`);
    embed.imagenPrincipalSubida = true;
  } else if (embed.imageUrl !== null) {
    builder.setImage(embed.imageUrl);
  }

  // Miniatura: archivo subido (attachment) o URL https.
  if (miniatura !== null) {
    archivos.push(new AttachmentBuilder(miniatura.buffer, { name: miniatura.nombreArchivo }));
    builder.setThumbnail(`attachment://${miniatura.nombreArchivo}`);
    embed.miniaturaSubida = true;
  } else if (embed.thumbnailUrl !== null) {
    builder.setThumbnail(embed.thumbnailUrl);
  }

  builder.setTimestamp();
  return { embed: builder, archivos };
}

/**
 * Contexto de bot mínimo para las acciones de sincronización: reutiliza los
 * servicios ya creados (`createAppServices`) y el cliente adjunto al servidor
 * web. Las funciones de sync solo usan `client`/`config`/`database`/`riot`/
 * `ddragon`/`profiles`, nunca `teamLobbies` (stub tipado).
 */
function construirContextoBot(ctx: WebContext & { client: Client }): BotContext {
  return {
    ...ctx.services,
    client: ctx.client,
    teamLobbies: null as unknown as TeamLobbyService,
  };
}

// ── Handlers ─────────────────────────────────────────────────────────────────

/**
 * `GET /api/admin/discord/channels`: canales de texto/anuncios del guild
 * configurado (id, nombre, tipo y categoría) para poblar el selector del panel.
 */
export async function handleAdminChannels(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  requireAdmin(ctx, req);
  const client = ctx.client;
  if (!client) {
    throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
  }

  const guild = await client.guilds.fetch(ctx.config.discordGuildId);
  const canales = await guild.channels.fetch();
  const lista: Array<{
    id: string;
    nombre: string;
    tipo: string;
    categoria: string | null;
  }> = [];
  for (const canal of canales.values()) {
    if (!canal) continue;
    if (canal.type !== ChannelType.GuildText && canal.type !== ChannelType.GuildAnnouncement) continue;
    lista.push({
      id: canal.id,
      nombre: canal.name,
      tipo: canal.type === ChannelType.GuildAnnouncement ? 'anuncios' : 'texto',
      categoria: canal.parentId ? (canales.get(canal.parentId)?.name ?? null) : null,
    });
  }
  lista.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

  sendJson(res, 200, { guildId: guild.id, channels: lista });
}

/** Serializa una publicación del panel para el historial web. */
function serializarMensajeAdmin(mensaje: {
  id: number;
  channelId: string;
  messageId: string;
  title: string | null;
  payloadJson: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}) {
  return {
    id: mensaje.id,
    channelId: mensaje.channelId,
    messageId: mensaje.messageId,
    title: mensaje.title,
    payload: mensaje.payloadJson,
    createdBy: mensaje.createdBy,
    createdAt: mensaje.createdAt,
    updatedAt: mensaje.updatedAt,
  };
}

/**
 * `GET /api/admin/discord/messages`: historial de publicaciones del panel
 * (más recientes primero) para la tabla "Historial de Publicaciones".
 */
export async function handleAdminMessagesList(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  requireAdmin(ctx, req);
  const mensajes = await ctx.services.database.listarMensajesAdminDiscord(50);
  sendJson(res, 200, { messages: mensajes.map(serializarMensajeAdmin) });
}

/**
 * `POST /api/admin/discord/messages`: publica un mensaje nuevo (o edita uno
 * existente si el body trae `messageId`) en el canal seleccionado, usando el
 * cliente del bot LOLSITO o el webhook del canal si se especifica.
 *
 * Body:
 * - `channelId` (requerido, snowflake del guild configurado).
 * - `messageId` (opcional): edita el mensaje original en vez de crear uno.
 * - `content` (opcional): texto plano fuera del embed (≤ 2000 caracteres).
 * - `embed` (opcional): `{ title, description, color, url, thumbnailUrl,
 *   imageUrl, footerText, fields[] }`.
 * - `imageDataUrl` / `thumbnailDataUrl` (opcionales): imagen subida como
 *   archivo (data URL base64 ≤ 8 MB) para imagen principal/miniatura.
 * - `webhookUrl` (opcional): webhook del canal; si se pasa, el mensaje se
 *   envía por el webhook en vez del bot (la edición siempre va por el bot).
 */
export async function handleAdminSendMessage(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const client = ctx.client;
  if (!client) {
    throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
  }

  const body = await readJsonBody(req, ADMIN_MAX_BODY_BYTES);

  const channelId = body.channelId;
  if (!esSnowflake(channelId)) {
    throw new HttpError(400, 'canal_invalido', 'Falta un "channelId" válido del servidor.');
  }

  const messageId = body.messageId !== undefined && body.messageId !== null ? String(body.messageId) : null;
  if (messageId !== null && !esSnowflake(messageId)) {
    throw new HttpError(400, 'message_id_invalido', 'El "messageId" a editar no es válido.');
  }

  const content = validarCadena(body.content, 'content', 2000);
  const embedBruto = normalizarEmbedAdmin(body.embed);
  if (content === null && embedBruto === null) {
    throw new HttpError(400, 'contenido_vacio', 'Escribe un contenido o construye un embed antes de enviar.');
  }
  if (content !== null) {
    const peligrosas = detectarMencionesPeligrosas(content);
    if (peligrosas.length > 0) {
      throw new HttpError(
        400,
        'menciones_prohibidas',
        `El contenido no puede incluir ${peligrosas.join(', ')} (el panel nunca pinguea a nadie).`,
      );
    }
  }

  const imagenPrincipal = parsearImagenBase64(body.imageDataUrl);
  if (body.imageDataUrl !== undefined && body.imageDataUrl !== null && body.imageDataUrl !== '' && imagenPrincipal === null) {
    throw new HttpError(400, 'imagen_invalida', 'La imagen subida debe ser un data URL png/jpeg/gif/webp de hasta 8 MB.');
  }
  const miniatura = parsearImagenBase64(body.thumbnailDataUrl);
  if (body.thumbnailDataUrl !== undefined && body.thumbnailDataUrl !== null && body.thumbnailDataUrl !== '' && miniatura === null) {
    throw new HttpError(400, 'miniatura_invalida', 'La miniatura subida debe ser un data URL png/jpeg/gif/webp de hasta 8 MB.');
  }

  const webhookUrl = body.webhookUrl !== undefined && body.webhookUrl !== null ? String(body.webhookUrl) : null;
  if (webhookUrl !== null && !esWebhookUrlValida(webhookUrl)) {
    throw new HttpError(400, 'webhook_invalido', 'El webhookUrl debe ser un webhook válido de Discord.');
  }

  // El canal destino debe pertenecer al guild configurado y ser publicable.
  const canal = await obtenerCanalPublicable({ ...ctx, client }, channelId);

  const embed =
    embedBruto !== null
      ? construirEmbedAdmin(embedBruto, imagenPrincipal, miniatura)
      : { embed: null, archivos: [] as AttachmentBuilder[] };

  // Menciones siempre desactivadas: ni @everyone/@here ni pings de rol/usuario.
  // Las menciones explícitas `<#id>`/`<@&id>` dentro del texto se muestran
  // como enlace pero NUNCA generan notificación.
  const opcionesMensaje = {
    ...(content !== null ? { content } : {}),
    ...(embed.embed !== null ? { embeds: [embed.embed] } : {}),
    ...(embed.archivos.length > 0 ? { files: embed.archivos } : {}),
    allowedMentions: { parse: [] as const },
  };

  let mensajeIdFinal: string;
  let editado = false;

  if (messageId !== null) {
    // Edición del mensaje original (siempre vía el bot: los webhooks no
    // permiten editar mensajes ajenos).
    const mensaje = await canal.messages.fetch(messageId).catch(() => null);
    if (!mensaje) {
      throw new HttpError(404, 'mensaje_no_encontrado', 'No existe el mensaje a editar en ese canal.');
    }
    await mensaje.edit(opcionesMensaje);
    mensajeIdFinal = messageId;
    editado = true;
  } else if (webhookUrl !== null) {
    // Publicación nueva por webhook del canal (el bot valida el canal igual).
    const webhook = new WebhookClient({ url: webhookUrl });
    try {
      const enviado = await webhook.send(opcionesMensaje);
      mensajeIdFinal = enviado.id;
    } finally {
      webhook.destroy();
    }
  } else {
    const enviado = await canal.send(opcionesMensaje);
    mensajeIdFinal = enviado.id;
  }

  // Auditoría + registro editable desde la web (`admin_discord_messages`).
  const payloadJson: Record<string, unknown> = {
    content: content ?? null,
    embed: embedBruto !== null ? { ...embedBruto } : null,
    origen: 'panel_web',
  };
  const titulo = embedBruto?.title ?? null;

  try {
    await ctx.services.database.guardarMensajeAdminDiscord({
      channelId,
      messageId: mensajeIdFinal,
      title: titulo,
      payloadJson,
      createdBy: actor.id,
    });
    await ctx.services.database.registrarAuditAdmin({
      actorId: actor.id,
      actorName: actor.nombre,
      action: editado ? 'editar_mensaje' : 'publicar_mensaje',
      channelId,
      messageId: mensajeIdFinal,
      detailJson: { title: titulo, viaWebhook: webhookUrl !== null },
    });
  } catch (error) {
    // La publicación ya ocurrió en Discord: el fallo de auditoría se loguea
    // pero no rompe la respuesta al admin.
    logger.error('No se pudo auditar la publicación del panel de administración', {
      actorId: actor.id,
      channelId,
      messageId: mensajeIdFinal,
      error,
    });
  }

  logger.info(editado ? 'Mensaje editado desde el panel de administración' : 'Mensaje publicado desde el panel de administración', {
    actorId: actor.id,
    channelId,
    messageId: mensajeIdFinal,
  });

  sendJson(res, 200, {
    ok: true,
    editado,
    messageId: mensajeIdFinal,
    channelId,
  });
}

/**
 * `DELETE /api/admin/discord/messages/:messageId`: elimina el mensaje en
 * Discord y borra su registro en `admin_discord_messages`. Si el mensaje ya
 * no existe en Discord (borrado a mano), el registro se limpia igual.
 */
export async function handleAdminDeleteMessage(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
  messageId: string,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  if (!esSnowflake(messageId)) {
    throw new HttpError(400, 'message_id_invalido', 'El "messageId" a eliminar no es válido.');
  }

  const registro = await ctx.services.database.obtenerMensajeAdminDiscord(messageId);
  const client = ctx.client;

  if (registro !== null && client !== null) {
    const canal = await client.channels.fetch(registro.channelId).catch(() => null);
    if (canal && canal.isTextBased()) {
      await canal.messages.delete(messageId).catch((error: unknown) => {
        // Mensaje ya borrado en Discord (404): el registro se limpia igual.
        logger.debug('No se pudo borrar el mensaje en Discord (¿ya no existe?)', {
          messageId,
          error,
        });
      });
    }
  }

  await ctx.services.database.borrarMensajeAdminDiscord(messageId);
  await ctx.services.database.registrarAuditAdmin({
    actorId: actor.id,
    actorName: actor.nombre,
    action: 'eliminar_mensaje',
    channelId: registro?.channelId ?? null,
    messageId,
  });

  logger.info('Mensaje del panel eliminado desde la web', {
    actorId: actor.id,
    messageId,
  });
  sendJson(res, 200, { ok: true, messageId });
}

/** Acciones administrativas internas admitidas por el endpoint. */
const ACCIONES_ADMIN = [
  'publicar_panel_vinculacion',
  'sincronizar_usuario',
  'sincronizar_todos',
] as const;

type AccionAdmin = (typeof ACCIONES_ADMIN)[number];

/**
 * `POST /api/admin/discord/actions`: acciones administrativas internas que
 * evitan llenar la barra `/` de Discord con comandos de admin:
 *
 * - `publicar_panel_vinculacion` (requiere `channelId`): publica el panel
 *   interactivo de vinculación (embed + botones de
 *   `panelVinculacionService`) en el canal y guarda su `message_id`.
 * - `sincronizar_usuario` (requiere `discordUserId`): fuerza la
 *   sincronización inmediata de roles/rangos de LoL y VALORANT del miembro.
 * - `sincronizar_todos`: refresco por lotes de TODAS las cuentas vinculadas
 *   en segundo plano (fire-and-forget con pausas anti-rate-limit).
 */
export async function handleAdminActions(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const body = await readJsonBody(req);

  const action = body.action;
  if (typeof action !== 'string' || !(ACCIONES_ADMIN as readonly string[]).includes(action)) {
    throw new HttpError(
      400,
      'accion_desconocida',
      `Acción desconocida. Acciones válidas: ${ACCIONES_ADMIN.join(', ')}.`,
    );
  }
  const accion = action as AccionAdmin;

  // ── Publicar el panel interactivo de vinculación ──
  if (accion === 'publicar_panel_vinculacion') {
    const client = ctx.client;
    if (!client) {
      throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
    }
    const channelId = body.channelId;
    if (!esSnowflake(channelId)) {
      throw new HttpError(400, 'canal_invalido', 'Falta un "channelId" válido del servidor.');
    }

    const canal = await obtenerCanalPublicable({ ...ctx, client }, channelId);
    const enviado = await canal.send({
      embeds: [buildPanelVinculacionEmbed()],
      components: buildPanelVinculacionButtons(),
      allowedMentions: { parse: [] },
    });

    await ctx.services.database.guardarMensajeAdminDiscord({
      channelId,
      messageId: enviado.id,
      title: 'Panel de vinculación',
      payloadJson: {
        content: null,
        embed: null,
        panel: 'vinculacion',
        origen: 'panel_web',
      },
      createdBy: actor.id,
    });
    await ctx.services.database.registrarAuditAdmin({
      actorId: actor.id,
      actorName: actor.nombre,
      action: 'publicar_panel_vinculacion',
      channelId,
      messageId: enviado.id,
    });

    logger.info('Panel de vinculación publicado desde el panel de administración', {
      actorId: actor.id,
      channelId,
      messageId: enviado.id,
    });
    sendJson(res, 200, { ok: true, messageId: enviado.id, channelId });
    return;
  }

  // ── Forzar la sincronización de un usuario ──
  if (accion === 'sincronizar_usuario') {
    const client = ctx.client;
    if (!client) {
      throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
    }
    const discordUserId = body.discordUserId;
    if (!esSnowflake(discordUserId)) {
      throw new HttpError(400, 'usuario_invalido', 'Falta un "discordUserId" válido del miembro.');
    }

    const contextoBot = construirContextoBot({ ...ctx, client });
    const [lol, valorant] = await Promise.all([
      syncUserRoles(contextoBot, discordUserId),
      syncValorantUserRoles(contextoBot, discordUserId, 'panel de administración (sync forzado)', {
        force: true,
      }),
    ]);

    await ctx.services.database.registrarAuditAdmin({
      actorId: actor.id,
      actorName: actor.nombre,
      action: 'sincronizar_usuario',
      detailJson: { discordUserId, lol, valorant },
    });

    sendJson(res, 200, { ok: true, discordUserId, lol, valorant });
    return;
  }

  // ── Refresco por lotes de todas las cuentas vinculadas (en segundo plano) ──
  const client = ctx.client;
  if (!client) {
    throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
  }
  const usuariosVinculados = await ctx.services.database.listLinkedUsers();
  const usuarios = usuariosVinculados.map((usuario) => usuario.discordId);
  const total = usuarios.length;
  const contextoBot = construirContextoBot({ ...ctx, client });

  // Fire-and-forget: el refresco corre en segundo plano con una pausa de 1 s
  // entre miembros (anti-rate-limit de Riot/HenrikDev). El admin recibe 202
  // inmediato con el total de cuentas en cola.
  void (async () => {
    logger.info('Refresco por lotes iniciado desde el panel de administración', {
      actorId: actor.id,
      total,
    });
    for (const discordId of usuarios) {
      try {
        await syncUserRoles(contextoBot, discordId);
        await syncValorantUserRoles(contextoBot, discordId, 'panel de administración (refresco masivo)', {
          force: true,
        });
      } catch (error) {
        logger.warn('Falló el refresco de un miembro durante el lote masivo', { discordId, error });
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    logger.info('Refresco por lotes completado', { actorId: actor.id, total });
  })().catch((error: unknown) => {
    logger.error('El refresco por lotes del panel de administración falló', { error });
  });

  await ctx.services.database.registrarAuditAdmin({
    actorId: actor.id,
    actorName: actor.nombre,
    action: 'sincronizar_todos',
    detailJson: { total },
  });

  sendJson(res, 202, { ok: true, enCurso: true, total });
}
