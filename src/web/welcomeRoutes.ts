import type { IncomingMessage, ServerResponse } from 'node:http';
import { AttachmentBuilder, type GuildBasedChannel } from 'discord.js';
import { logger } from '../utils/logger.js';
import { buildWelcomeEmbedTarjeta } from '../embeds/welcomeEmbed.js';
import { ensureWelcomeChannel } from '../services/channelSetupService.js';
import { isCloudinaryConfigured, uploadWelcomeImage } from '../services/cloudinaryService.js';
import {
  WELCOME_CARD_FILENAME,
  WELCOME_IMAGEN_MAX_BYTES,
  WELCOME_TOP_TEXT_DEFAULT,
  WELCOME_TOP_TEXT_MAX,
  componerTarjetaBienvenida,
  esUrlImagenBienvenidaValida,
  invalidarConfiguracionBienvenida,
  obtenerConfiguracionBienvenida,
} from '../services/welcomeCardService.js';
import type { DiscordWelcomeConfig } from '../types/app.js';
import { detectarMencionesPeligrosas, requireAdmin, type AdminActor } from './adminRoutes.js';
import type { WebContext } from './context.js';
import { HttpError, readJsonBody, sendJson } from './http.js';

/**
 * API del configurador de tarjeta de bienvenida del panel `/admin`
 * (rutas `/api/admin/discord/welcome*`).
 *
 * Seguridad: idéntica al resto del panel — `requireAdmin` (sesión de
 * `DISCORD_ADMIN_IDS` o header `X-Admin-Token`), menciones `@everyone`/`@here`
 * prohibidas en el texto superior, URLs de imagen solo `https://` e imágenes
 * subidas como data URL (png/apng/jpeg/webp/gif ≤ 8 MB) que se hospedan en
 * Cloudinary (`ligoleyen/welcome`) cuando hay credenciales.
 *
 * Endpoints:
 * - `GET  /api/admin/discord/welcome`: configuración activa (+ si Cloudinary
 *   está configurado, para que la UI ofrezca subida de archivos o URLs).
 * - `POST /api/admin/discord/welcome`: guarda la configuración (reemplazo
 *   completo: URLs, texto superior y activo/inactivo) + auditoría.
 * - `POST /api/admin/discord/welcome/test`: publica una prueba de la tarjeta
 *   compuesta en el canal de bienvenida con `allowedMentions: { parse: [] }`
 *   (acepta el mismo body que el guardado para probar cambios sin guardar).
 */

/** Límite del body (dos imágenes base64 de hasta 8 MB + JSON). */
const WELCOME_MAX_BODY_BYTES = 24 * 1024 * 1024;

/** Imagen de bienvenida decodificada lista para subir a Cloudinary. */
interface ImagenBienvenida {
  buffer: Buffer;
  mime: string;
  extension: string;
}

/**
 * Convierte un data URL de imagen (`data:image/png;base64,...`) en buffer con
 * su MIME. Acepta png/apng/jpeg/webp/gif hasta 8 MB; null si es inválida.
 */
export function parsearImagenBienvenida(valor: unknown): ImagenBienvenida | null {
  if (typeof valor !== 'string') return null;
  const coincide = /^data:image\/(png|apng|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    valor.trim(),
  );
  if (!coincide) return null;
  const tipo = (coincide[1] ?? '').toLowerCase();
  const extension = tipo === 'jpeg' ? 'jpg' : tipo === 'apng' ? 'png' : tipo;
  let buffer: Buffer;
  try {
    buffer = Buffer.from((coincide[2] ?? '').replace(/\s+/g, ''), 'base64');
  } catch {
    return null;
  }
  if (buffer.length === 0 || buffer.length > WELCOME_IMAGEN_MAX_BYTES) return null;
  return {
    buffer,
    mime: `image/${extension === 'jpg' ? 'jpeg' : extension}`,
    extension,
  };
}

/** Configuración de bienvenida normalizada lista para guardar. */
export interface ConfigBienvenidaNormalizada {
  enabled: boolean;
  topText: string;
  backgroundUrl: string | null;
  frameUrl: string | null;
  fondoSubida: ImagenBienvenida | null;
  marcoSubida: ImagenBienvenida | null;
}

/**
 * Valida y normaliza el body del configurador (reemplazo completo):
 * - `enabled`: booleano (cualquier valor que no sea `true` desactiva).
 * - `topText`: ≤ 60 caracteres, sin `@everyone`/`@here`; vacío/ausente →
 *   default `BIENVENIDO A LIGOLEYEN`.
 * - `backgroundUrl`/`frameUrl`: URL https ≤ 512 o null (vacío = quitar).
 * - `backgroundDataUrl`/`frameDataUrl`: subida opcional (data URL de imagen
 *   ≤ 8 MB) que tiene prioridad sobre la URL manual.
 * Lanza `HttpError` 400 ante cualquier campo inválido.
 */
export function normalizarConfigBienvenida(body: Record<string, unknown>): ConfigBienvenidaNormalizada {
  const enabled = body.enabled === true;

  // Texto superior.
  let topText = WELCOME_TOP_TEXT_DEFAULT;
  if (body.topText !== undefined && body.topText !== null && body.topText !== '') {
    if (typeof body.topText !== 'string') {
      throw new HttpError(400, 'campo_invalido', 'El campo "topText" debe ser texto.');
    }
    // Se guarda en mayúsculas: la tarjeta siempre lo renderiza así y queda
    // consistente con el default `BIENVENIDO A LIGOLEYEN`.
    const limpio = body.topText.replace(/\s+/g, ' ').trim().toUpperCase();
    if (limpio.length > WELCOME_TOP_TEXT_MAX) {
      throw new HttpError(
        400,
        'campo_demasiado_largo',
        `El texto superior supera el límite de ${WELCOME_TOP_TEXT_MAX} caracteres.`,
      );
    }
    const peligrosas = detectarMencionesPeligrosas(limpio);
    if (peligrosas.length > 0) {
      throw new HttpError(
        400,
        'menciones_prohibidas',
        `El texto superior no puede incluir ${peligrosas.join(', ')}.`,
      );
    }
    if (limpio) topText = limpio;
  }

  // URLs manuales de fondo/marco.
  const leerUrl = (campo: string): string | null => {
    const valor = body[campo];
    if (valor === undefined || valor === null) return null;
    if (typeof valor !== 'string') {
      throw new HttpError(400, 'campo_invalido', `El campo "${campo}" debe ser texto.`);
    }
    const limpio = valor.trim();
    if (!limpio) return null;
    if (!esUrlImagenBienvenidaValida(limpio)) {
      throw new HttpError(
        400,
        'url_invalida',
        `La URL de "${campo}" debe empezar por https:// (máximo 512 caracteres).`,
      );
    }
    return limpio;
  };
  const backgroundUrl = leerUrl('backgroundUrl');
  const frameUrl = leerUrl('frameUrl');

  // Subidas de archivo (data URL base64).
  const leerSubida = (campo: string, mensaje: string): ImagenBienvenida | null => {
    const valor = body[campo];
    if (valor === undefined || valor === null || valor === '') return null;
    const imagen = parsearImagenBienvenida(valor);
    if (imagen === null) throw new HttpError(400, 'imagen_invalida', mensaje);
    return imagen;
  };
  const fondoSubida = leerSubida(
    'backgroundDataUrl',
    'La imagen de fondo subida debe ser un data URL png/jpeg/webp/gif de hasta 8 MB.',
  );
  const marcoSubida = leerSubida(
    'frameDataUrl',
    'La imagen del marco subida debe ser un data URL png/jpeg/webp/gif de hasta 8 MB.',
  );

  return { enabled, topText, backgroundUrl, frameUrl, fondoSubida, marcoSubida };
}

/** ¿El body trae algún campo del configurador (para el endpoint de prueba)? */
export function bodyTieneCamposBienvenida(body: Record<string, unknown>): boolean {
  return ['enabled', 'topText', 'backgroundUrl', 'frameUrl', 'backgroundDataUrl', 'frameDataUrl'].some(
    (campo) => body[campo] !== undefined,
  );
}

/** Serializa la configuración para el contrato REST del panel. */
export function serializarConfigBienvenida(config: DiscordWelcomeConfig): {
  enabled: boolean;
  backgroundUrl: string | null;
  frameUrl: string | null;
  topText: string;
  updatedBy: string | null;
  updatedAt: string | null;
} {
  return {
    enabled: config.enabled,
    backgroundUrl: config.backgroundUrl,
    frameUrl: config.frameUrl,
    topText: config.topText,
    updatedBy: config.updatedBy,
    updatedAt: config.updatedAt === '' ? null : config.updatedAt,
  };
}

/**
 * Resuelve las URLs finales de fondo/marco: la subida a Cloudinary (si la
 * hubo) tiene prioridad sobre la URL manual. Lanza 400 si hay subida sin
 * Cloudinary configurado y 502 si la subida falla.
 */
async function resolverUrlsBienvenida(
  normalizada: ConfigBienvenidaNormalizada,
): Promise<{ backgroundUrl: string | null; frameUrl: string | null; subidas: { fondo: boolean; marco: boolean } }> {
  const subir = async (imagen: ImagenBienvenida, hint: string): Promise<string> => {
    if (!isCloudinaryConfigured()) {
      throw new HttpError(
        400,
        'cloudinary_no_configurado',
        'Para subir imágenes configura CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET en el entorno, o pega una URL https válida.',
      );
    }
    const resultado = await uploadWelcomeImage(imagen.buffer, hint, imagen.mime);
    if (!resultado.ok) {
      throw new HttpError(
        502,
        'cloudinary_fallo',
        `No se pudo subir la imagen a Cloudinary: ${resultado.message}`,
      );
    }
    return resultado.result.secureUrl;
  };

  const backgroundUrl =
    normalizada.fondoSubida !== null
      ? await subir(normalizada.fondoSubida, 'bienvenida-fondo')
      : normalizada.backgroundUrl;
  const frameUrl =
    normalizada.marcoSubida !== null
      ? await subir(normalizada.marcoSubida, 'bienvenida-marco')
      : normalizada.frameUrl;

  return {
    backgroundUrl,
    frameUrl,
    subidas: { fondo: normalizada.fondoSubida !== null, marco: normalizada.marcoSubida !== null },
  };
}

/** Guarda la configuración normalizada en Neon + auditoría + invalida caché. */
async function guardarConfiguracionBienvenida(
  ctx: WebContext,
  actor: AdminActor,
  normalizada: ConfigBienvenidaNormalizada,
  origen: string,
): Promise<DiscordWelcomeConfig> {
  const urls = await resolverUrlsBienvenida(normalizada);
  const config = await ctx.services.database.guardarConfigBienvenida({
    enabled: normalizada.enabled,
    backgroundUrl: urls.backgroundUrl,
    frameUrl: urls.frameUrl,
    topText: normalizada.topText,
    updatedBy: actor.id,
  });
  invalidarConfiguracionBienvenida();

  try {
    await ctx.services.database.registrarAuditAdmin({
      actorId: actor.id,
      actorName: actor.nombre,
      action: 'guardar_bienvenida',
      detailJson: {
        origen,
        enabled: config.enabled,
        topText: config.topText,
        backgroundUrl: config.backgroundUrl,
        frameUrl: config.frameUrl,
        subidas: urls.subidas,
      },
    });
  } catch (error) {
    logger.error('No se pudo auditar el guardado de la configuración de bienvenida', {
      actorId: actor.id,
      error,
    });
  }

  logger.info('Configuración de bienvenida guardada desde el panel de administración', {
    actorId: actor.id,
    enabled: config.enabled,
    ...urls.subidas,
  });
  return config;
}

// ── Handlers ─────────────────────────────────────────────────────────────────

/**
 * `GET /api/admin/discord/welcome`: configuración activa de la tarjeta de
 * bienvenida (defaults si el admin nunca la guardó) + si Cloudinary está
 * configurado (la UI ofrece subida de archivos solo entonces).
 */
export async function handleAdminWelcomeGet(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  requireAdmin(ctx, req);
  const config = await obtenerConfiguracionBienvenida(ctx.services.database);
  sendJson(res, 200, {
    config: serializarConfigBienvenida(config),
    cloudinaryConfigured: isCloudinaryConfigured(),
  });
}

/**
 * `POST /api/admin/discord/welcome`: guarda la configuración activa
 * (reemplazo completo). Body: `{ enabled, topText?, backgroundUrl?,
 * frameUrl?, backgroundDataUrl?, frameDataUrl? }`. Audita en
 * `admin_audit_logs` con la acción `guardar_bienvenida`.
 */
export async function handleAdminWelcomeSave(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const body = await readJsonBody(req, WELCOME_MAX_BODY_BYTES);
  const normalizada = normalizarConfigBienvenida(body);
  const config = await guardarConfiguracionBienvenida(ctx, actor, normalizada, 'panel_web');
  sendJson(res, 200, { ok: true, config: serializarConfigBienvenida(config) });
}

/**
 * `POST /api/admin/discord/welcome/test`: publica una prueba REAL de la
 * tarjeta compuesta (mismo payload que `guildMemberAdd`) en el canal de
 * bienvenida del guild configurado. Acepta el body del guardado: si trae
 * campos del configurador, los guarda primero (probar cambios sin guardar no
 * es necesario: se audita como `guardar_bienvenida` + `probar_bienvenida`).
 *
 * El mensaje lleva SIEMPRE `allowedMentions: { parse: [] }`: nadie es
 * notificado. El avatar de ejemplo es el del admin que prueba (o el del bot
 * si no está en el guild); si fallara su descarga la tarjeta se compone sin
 * avatar (fallback seguro).
 */
export async function handleAdminWelcomeTest(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const client = ctx.client;
  if (!client) {
    throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
  }

  const body = await readJsonBody(req, WELCOME_MAX_BODY_BYTES);
  let config: DiscordWelcomeConfig;
  if (bodyTieneCamposBienvenida(body)) {
    // El admin prueba con cambios sin guardar: se persisten primero.
    const normalizada = normalizarConfigBienvenida(body);
    config = await guardarConfiguracionBienvenida(ctx, actor, normalizada, 'panel_web_prueba');
  } else {
    config = await obtenerConfiguracionBienvenida(ctx.services.database);
  }

  // Canal de bienvenida (misma garantía que guildMemberAdd) + fallback por env.
  const guild = await client.guilds.fetch(ctx.config.discordGuildId);
  let canal: GuildBasedChannel | null = await ensureWelcomeChannel(
    guild,
    ctx.services.database,
  );
  if (!canal) {
    canal = await guild.channels.fetch(ctx.config.welcomeChannelId).catch(() => null);
  }
  if (!canal || !canal.isSendable()) {
    throw new HttpError(
      404,
      'canal_no_encontrado',
      'No hay un canal de bienvenida publicable en el servidor.',
    );
  }

  // Avatar de ejemplo: el del admin que prueba; si falla, el del bot.
  let avatarUrl: string | null = null;
  try {
    const miembroAdmin = await guild.members.fetch(actor.id);
    avatarUrl = miembroAdmin.user.displayAvatarURL({ extension: 'png', size: 256 });
  } catch {
    avatarUrl = null;
  }
  if (avatarUrl === null && client.user) {
    avatarUrl = client.user.displayAvatarURL({ extension: 'png', size: 256 });
  }

  const tarjeta = await componerTarjetaBienvenida({
    backgroundUrl: config.backgroundUrl,
    frameUrl: config.frameUrl,
    topText: config.topText,
    avatarUrl,
  });

  const mensaje = await canal.send({
    content:
      '🧪 **Prueba de la tarjeta de bienvenida** — mensaje de prueba del panel `/admin` ' +
      '(ningún miembro fue notificado; así se verá al entrar alguien nuevo):',
    files: [new AttachmentBuilder(tarjeta.buffer, { name: WELCOME_CARD_FILENAME })],
    embeds: [
      buildWelcomeEmbedTarjeta({
        mention: null,
        nombreArchivoImagen: WELCOME_CARD_FILENAME,
      }),
    ],
    allowedMentions: { parse: [] },
  });

  try {
    await ctx.services.database.registrarAuditAdmin({
      actorId: actor.id,
      actorName: actor.nombre,
      action: 'probar_bienvenida',
      channelId: canal.id,
      messageId: mensaje.id,
      detailJson: { capas: tarjeta.capas, usoFallback: tarjeta.usoFallback },
    });
  } catch (error) {
    logger.error('No se pudo auditar la prueba de la tarjeta de bienvenida', {
      actorId: actor.id,
      error,
    });
  }

  logger.info('Prueba de tarjeta de bienvenida publicada desde el panel', {
    actorId: actor.id,
    channelId: canal.id,
    messageId: mensaje.id,
    usoFallback: tarjeta.usoFallback,
  });

  sendJson(res, 200, {
    ok: true,
    messageId: mensaje.id,
    channelId: canal.id,
    channelName: canal.name,
    capas: tarjeta.capas,
    usoFallback: tarjeta.usoFallback,
    config: serializarConfigBienvenida(config),
  });
}