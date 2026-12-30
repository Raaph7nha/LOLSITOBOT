import type { IncomingMessage, ServerResponse } from 'node:http';
import { PermissionFlagsBits } from 'discord.js';
import { logger } from '../utils/logger.js';
import {
  esModoEncuadreSticker,
  normalizarStickerABuffer,
  STICKER_MAX_LADO,
  type ModoEncuadreSticker,
} from '../services/stickerService.js';
import type { WebContext } from './context.js';
import { requireAdmin } from './adminRoutes.js';
import { HttpError, readJsonBody, sendJson } from './http.js';

/**
 * Carga MASIVA de stickers y sonidos de soundboard desde el panel de
 * administración `/admin` (rutas `/api/admin/discord/stickers` y
 * `/api/admin/discord/soundboard-sounds`).
 *
 * Seguridad: idéntica al resto del panel admin — `requireAdmin` (sesión de
 * `DISCORD_ADMIN_IDS` o `ADMIN_API_TOKEN` por header `X-Admin-Token`).
 *
 * Diseño:
 * - Los archivos viajan como data URLs base64 dentro del body JSON (mismo
 *   patrón que `POST /api/admin/discord/messages`): el servidor es `node:http`
 *   puro y evita parser multipart.
 * - Los stickers se NORMALIZAN a PNG 320×320 centrado antes de llamar a
 *   `guild.stickers.create` (`services/stickerService.ts`): modo `contain`
 *   (lienzo transparente, sin recortar bordes, por defecto) o `cover`
 *   (llena y recorta centrado). Se aceptan PNG/JPEG/WebP/GIF ≤ 512 KB y ≤
 *   4096 px por lado; el peso y el formato se REVALIDAN tras normalizar y
 *   cada fallo se reporta POR ARCHIVO sin abortar el lote.
 * - Audio webm/ogg/mp3/wav/mp4/aac ≤ 512 KB para soundboard.
 * - Lotes con concurrencia controlada (2 en paralelo), pausa entre creaciones
 *   y UN reintento ante 429 respetando `Retry-After`.
 * - Resultado POR ARCHIVO (`creado`/`error` + `motivo`) y auditoría completa
 *   en `admin_audit_logs`.
 */

/** Límite del body de carga masiva (imágenes/audios base64 de hasta 512 KB c/u). */
const ADMIN_MEDIA_MAX_BODY_BYTES = 12 * 1024 * 1024;

/** Máximo de archivos por lote (evita timeouts en Render). */
export const LOTE_MAX_ARCHIVOS = 10;

/** Tamaño máximo por archivo (límite de la API de Discord: 512 KB). */
export const ARCHIVO_MAX_BYTES = 512 * 1024;

/** Dimensión EXACTA exigida a los stickers por Discord (px). */
export const STICKER_ANCHO = 320;
export const STICKER_ALTO = 320;

/** MIME de imagen aceptados como fuente de stickers (la salida siempre es PNG 320×320). */
const MIMES_IMAGEN_VALIDOS = new Set([
  'image/png',
  'image/apng',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** Concurrencia de las creaciones dentro de un lote. */
const CONCURRENCIA_LOTE = 2;

/** Pausa entre creaciones consecutivas (anti rate-limit de Discord). */
const PAUSA_ENTRE_CREACIONES_MS = 1_500;

// ── Validación pura de archivos (testeable) ──────────────────────────────────

/** Dimensiones de una imagen PNG/APNG leídas del bloque IHDR. */
export interface DimensionesImagen {
  ancho: number;
  alto: number;
}

/**
 * Extrae las dimensiones de un buffer PNG/APNG (firma PNG + chunk `IHDR`:
 * ancho y alto big-endian en los bytes 16..23). Sin dependencias externas:
 * sticker y PNG comparten cabecera. null si no es PNG/APNG válido o el buffer
 * es demasiado corto.
 */
export function parsearDimensionesPng(buffer: Buffer): DimensionesImagen | null {
  const firmaPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(firmaPng)) return null;
  // IHDR viene justo después de la firma: 4 bytes de largo + 'IHDR'.
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  const ancho = buffer.readUInt32BE(16);
  const alto = buffer.readUInt32BE(20);
  if (!Number.isFinite(ancho) || !Number.isFinite(alto) || ancho === 0 || alto === 0) return null;
  return { ancho, alto };
}

/** Convierte un data URL base64 en Buffer; null si no es `data:<mime>;base64,...`. */
export function bufferDeDataUrl(valor: unknown): { buffer: Buffer; mime: string } | null {
  if (typeof valor !== 'string') return null;
  const coincide = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    valor.trim(),
  );
  if (!coincide) return null;
  let buffer: Buffer;
  try {
    buffer = Buffer.from((coincide[2] ?? '').replace(/\s+/g, ''), 'base64');
  } catch {
    return null;
  }
  if (buffer.length === 0 || buffer.length > ARCHIVO_MAX_BYTES) return null;
  return { buffer, mime: (coincide[1] ?? '').toLowerCase() };
}

/**
 * Normaliza un nombre editable de archivo: recorta, colapsa espacios y limita
 * a 1..100 caracteres. Si viene vacío, usa el nombre del archivo original
 * (sin extensión) como respaldo determinista.
 */
export function normalizarNombreArchivo(
  nombreEditable: unknown,
  nombreArchivoOriginal: string | undefined,
): string | null {
  const limpio =
    typeof nombreEditable === 'string' ? nombreEditable.replace(/\s+/g, ' ').trim() : '';
  if (limpio) return limpio.slice(0, 100);
  const respaldo = (nombreArchivoOriginal ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.[a-z0-9]+$/i, '');
  return respaldo ? respaldo.slice(0, 100) : null;
}

/** Resultado de validar un sticker del lote. */
export interface ResultadoValidacionSticker {
  ok: boolean;
  motivo?: string;
  buffer?: Buffer;
  nombre: string;
  descripcion: string;
  tags: string;
  /** Modo de encuadre de la normalización (`contain` por defecto). */
  modo: ModoEncuadreSticker;
}

/**
 * Valida UN sticker del lote antes de enviarlo a Discord:
 * - data URL de imagen (PNG/APNG/JPEG/WebP/GIF; algunos navegadores reportan
 *   APNG como `image/png`), buffer ≤ 512 KB;
 * - PNG/APNG: dimensiones legibles del IHDR y ≤ 4096 px por lado (rechazo
 *   temprano anti-picos de memoria; el resto de formatos se valida al
 *   normalizar). La dimensión EXACTA 320×320 ya no se exige en la fuente: la
 *   normalización (`stickerService`) la produce a partir de cualquier fuente;
 * - `tags` = un emoji unicode (obligatorio en la API);
 * - `descripcion` de 2..100 caracteres (la API la exige para stickers);
 * - nombre normalizado 1..100 (respaldo: nombre del archivo);
 * - `modo` de encuadre opcional: `contain` (defecto) o `cover`.
 */
export function validarStickerDelLote(campo: Record<string, unknown>): ResultadoValidacionSticker {
  const nombre =
    normalizarNombreArchivo(campo.nombre ?? campo.name, typeof campo.nombreArchivo === 'string' ? campo.nombreArchivo : undefined) ?? '';
  const descripcion =
    typeof campo.descripcion === 'string' ? campo.descripcion.replace(/\s+/g, ' ').trim() : '';
  const tags = typeof campo.tags === 'string' ? campo.tags.trim() : '';

  // Modo de encuadre de la normalización (opcional; `contain` por defecto).
  const modoBruto = campo.modo ?? campo.modoEncuadre ?? 'contain';
  if (!esModoEncuadreSticker(modoBruto)) {
    return {
      ok: false,
      motivo: `Modo de encuadre desconocido ("${String(modoBruto)}"): usa "contain" o "cover".`,
      nombre,
      descripcion,
      tags,
      modo: 'contain',
    };
  }
  const modo: ModoEncuadreSticker = modoBruto;

  if (!nombre) return { ok: false, motivo: 'Falta el nombre del sticker.', nombre, descripcion, tags, modo };
  if (descripcion.length < 2 || descripcion.length > 100) {
    return {
      ok: false,
      motivo: 'La descripción debe tener entre 2 y 100 caracteres.',
      nombre,
      descripcion,
      tags,
      modo,
    };
  }
  if (!tags || tags.length > 8) {
    return { ok: false, motivo: 'Falta el emoji (tags): debe ser un único emoji unicode.', nombre, descripcion, tags, modo };
  }

  const archivo = bufferDeDataUrl(campo.imageDataUrl ?? campo.imagenDataUrl);
  if (!archivo) {
    return {
      ok: false,
      motivo: 'Imagen inválida: usa un data URL de imagen (PNG/JPEG/WebP/GIF) de hasta 512 KB.',
      nombre,
      descripcion,
      tags,
      modo,
    };
  }
  if (!MIMES_IMAGEN_VALIDOS.has(archivo.mime)) {
    return {
      ok: false,
      motivo: `Formato no soportado (${archivo.mime}): usa PNG, JPEG, WebP o GIF.`,
      nombre,
      descripcion,
      tags,
      modo,
    };
  }
  // PNG/APNG: rechazo temprano de lados > 4096 px leyendo el IHDR (evita
  // picos de memoria al decodificar). Otros formatos: lo valida la normalización.
  if (archivo.mime === 'image/png' || archivo.mime === 'image/apng') {
    const dimensiones = parsearDimensionesPng(archivo.buffer);
    if (!dimensiones) {
      return {
        ok: false,
        motivo: 'No se pudieron leer las dimensiones: el archivo no es un PNG/APNG válido.',
        nombre,
        descripcion,
        tags,
        modo,
      };
    }
    if (dimensiones.ancho > STICKER_MAX_LADO || dimensiones.alto > STICKER_MAX_LADO) {
      return {
        ok: false,
        motivo: `La imagen mide ${dimensiones.ancho}×${dimensiones.alto} px; el máximo es ${STICKER_MAX_LADO} px por lado.`,
        nombre,
        descripcion,
        tags,
        modo,
      };
    }
  }
  return { ok: true, buffer: archivo.buffer, nombre, descripcion, tags, modo };
}

/** MIME de audio aceptados para el soundboard de Discord. */
const MIMES_AUDIO_VALIDOS = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/aac',
]);

/** Resultado de validar un sonido del lote. */
export interface ResultadoValidacionSonido {
  ok: boolean;
  motivo?: string;
  buffer?: Buffer;
  nombre: string;
  emoji?: string;
  mime: string;
}

/**
 * Valida UN sonido del lote: data URL de audio (webm/ogg/mp3/wav/mp4/aac) ≤
 * 512 KB, nombre normalizado 1..100 y emoji opcional de 1..8 caracteres.
 */
export function validarSonidoDelLote(campo: Record<string, unknown>): ResultadoValidacionSonido {
  const nombre =
    normalizarNombreArchivo(campo.nombre ?? campo.name, typeof campo.nombreArchivo === 'string' ? campo.nombreArchivo : undefined) ?? '';
  const emoji = typeof campo.emoji === 'string' ? campo.emoji.trim() : undefined;

  if (!nombre) return { ok: false, motivo: 'Falta el nombre del sonido.', nombre, mime: '' };
  if (emoji !== undefined && (emoji.length === 0 || emoji.length > 8)) {
    return { ok: false, motivo: 'El emoji debe tener entre 1 y 8 caracteres.', nombre, mime: '', emoji };
  }

  const archivo = bufferDeDataUrl(campo.audioDataUrl ?? campo.sonidoDataUrl);
  if (!archivo) {
    return {
      ok: false,
      motivo: 'Audio inválido: usa un data URL de hasta 512 KB.',
      nombre,
      mime: '',
      ...(emoji !== undefined ? { emoji } : {}),
    };
  }
  if (!MIMES_AUDIO_VALIDOS.has(archivo.mime)) {
    return {
      ok: false,
      motivo: `Formato no soportado (${archivo.mime}): usa webm, ogg, mp3, wav, mp4 o aac.`,
      nombre,
      mime: archivo.mime,
      ...(emoji !== undefined ? { emoji } : {}),
    };
  }
  return {
    ok: true,
    buffer: archivo.buffer,
    nombre,
    mime: archivo.mime,
    ...(emoji !== undefined ? { emoji } : {}),
  };
}

// ── Clasificación de errores de Discord (400/403/429/503 y cupos) ────────────

/** Error HTTP de Discord detectado en un `catch`. */
interface ErrorDiscordDetectado {
  status: number | null;
  message: string;
}

function detectarErrorDiscord(error: unknown): ErrorDiscordDetectado {
  const registro = (error ?? {}) as Record<string, unknown>;
  const status =
    typeof registro.status === 'number'
      ? registro.status
      : typeof registro.httpStatus === 'number'
        ? registro.httpStatus
        : null;
  const message = error instanceof Error ? error.message : String(error ?? 'error desconocido');
  return { status, message };
}

/** Resultado de clasificar un fallo de creación (motivo para el admin + reintento). */
export interface ClasificacionErrorCreacion {
  motivo: string;
  /** true = vale la pena reintentar UNA vez (429 con Retry-After). */
  reintentar: boolean;
  retryAfterMs: number;
}

/**
 * Clasifica el error de una creación de sticker/sonido para devolver un
 * motivo claro por archivo y decidir el reintento ante 429 (respetando
 * `Retry-After` cuando Discord lo envía). Mensajes de cupo agotado
 * (stickers/soundboard según boost/permisos) se traducen a español.
 */
export function clasificarErrorCreacion(error: unknown): ClasificacionErrorCreacion {
  const { status, message } = detectarErrorDiscord(error);
  const retryHeader =
    typeof (error as { retryAfter?: unknown } | null)?.retryAfter === 'number'
      ? ((error as { retryAfter: number }).retryAfter)
      : 0;

  if (status === 429) {
    return {
      motivo: 'Rate limit de Discord (429): se reintentó respetando Retry-After.',
      reintentar: true,
      retryAfterMs: retryHeader > 0 ? retryHeader * 1000 : 3_000,
    };
  }
  if (status === 403) {
    return {
      motivo:
        'Discord rechazó la acción (403): el bot no tiene el permiso necesario (gestionar emojis/stickers) o la cuenta del servidor no alcanza el cupo.',
      reintentar: false,
      retryAfterMs: 0,
    };
  }
  if (status === 503 || status === null) {
    return {
      motivo: status === 503
        ? 'Servicio de Discord no disponible (503): reintenta el lote en unos minutos.'
        : `Fallo de red con Discord: ${message.slice(0, 200)}`,
      reintentar: false,
      retryAfterMs: 0,
    };
  }
  if (status === 400) {
    // Cupos: Discord responde 400 con mensajes de límite alcanzado.
    if (/maximum|límite|limit reached|slot/i.test(message) && /sticker/i.test(message)) {
      return {
        motivo: 'El servidor no tiene cupos de stickers disponibles (sube el nivel de boost del servidor).',
        reintentar: false,
        retryAfterMs: 0,
      };
    }
    if (/maximum|límite|limit reached|slot/i.test(message) && /sound/i.test(message)) {
      return {
        motivo: 'El servidor no tiene cupos de sonidos de soundboard disponibles.',
        reintentar: false,
        retryAfterMs: 0,
      };
    }
    return {
      motivo: `Discord rechazó el archivo (400): ${message.slice(0, 200)}`,
      reintentar: false,
      retryAfterMs: 0,
    };
  }
  return {
    motivo: `Error inesperado (${status ?? 'sin status'}): ${message.slice(0, 200)}`,
    reintentar: false,
    retryAfterMs: 0,
  };
}

/**
 * Procesa un lote con concurrencia controlada preservando el orden de
 * resultados. Nunca lanza por item: cada worker decide su propio manejo de
 * errores (este helper solo orquesta).
 */
export async function procesarLoteConCurrencia<T, R>(
  items: readonly T[],
  concurrencia: number,
  worker: (item: T, indice: number) => Promise<R>,
): Promise<R[]> {
  const resultados = new Array<R>(items.length);
  let proximo = 0;
  const trabajador = async (): Promise<void> => {
    for (;;) {
      const indice = proximo;
      proximo += 1;
      const item = items[indice];
      if (item === undefined) return;
      resultados[indice] = await worker(item, indice);
    }
  };
  const size = Math.max(1, Math.min(concurrencia, items.length));
  await Promise.all(Array.from({ length: size }, () => trabajador()));
  return resultados;
}

function dormir(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resultado por archivo del lote (contrato con la web). */
export interface ResultadoArchivoLote {
  nombre: string;
  estado: 'creado' | 'error';
  motivo?: string;
  id?: string;
}

/** Resumen numérico del lote. */
export interface ResumenLote {
  total: number;
  creados: number;
  errores: number;
  omitidosValidacion: number;
}

// ── Handlers ─────────────────────────────────────────────────────────────────

/**
 * `POST /api/admin/discord/stickers`: crea stickers en `DISCORD_GUILD_ID` con
 * `guild.stickers.create`. Body:
 * `{ stickers: [{ nombre?, nombreArchivo?, imageDataUrl, descripcion, tags, modo? }] }`
 * (máx. `LOTE_MAX_ARCHIVOS`). Cada imagen se NORMALIZA a PNG 320×320 centrado
 * (`modo: "contain"` transparente por defecto o `"cover"` centrado) antes de
 * crearla; se revalida peso/formato tras normalizar y cada fallo se reporta
 * POR ARCHIVO sin abortar el lote. Requiere el permiso del bot
 * `ManageEmojisAndStickers`; reintenta 429 una vez con Retry-After y devuelve
 * el resultado por archivo + auditoría en `admin_audit_logs`.
 */
export async function handleAdminStickers(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const client = ctx.client;
  if (!client) {
    throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
  }

  const body = await readJsonBody(req, ADMIN_MEDIA_MAX_BODY_BYTES);
  const bruto = body.stickers ?? body.archivos;
  if (!Array.isArray(bruto) || bruto.length === 0) {
    throw new HttpError(400, 'lote_vacio', 'Se esperaba una lista "stickers" con al menos un archivo.');
  }
  if (bruto.length > LOTE_MAX_ARCHIVOS) {
    throw new HttpError(
      400,
      'lote_demasiado_grande',
      `Máximo ${LOTE_MAX_ARCHIVOS} stickers por lote (el resto, en otro lote).`,
    );
  }

  const guild = await client.guilds.fetch(ctx.config.discordGuildId);
  // Validación EXPLÍCITA de permisos del bot antes de procesar el lote.
  const puedeGestionar = guild.members.me?.permissions.has(PermissionFlagsBits.ManageEmojisAndStickers) === true;
  if (!puedeGestionar) {
    throw new HttpError(
      403,
      'sin_permisos',
      'El bot necesita el permiso "Gestionar emojis y stickers" en el servidor para crear stickers.',
    );
  }

  // 1) Validación por archivo ANTES de tocar Discord (evita timeouts y 400).
  const validados = bruto.map((campo) => {
    const registro = (campo ?? {}) as Record<string, unknown>;
    return validarStickerDelLote(registro);
  });

  // 2) Creación con concurrencia controlada + reintento único en 429.
  const resultados = await procesarLoteConCurrencia(validados, CONCURRENCIA_LOTE, async (validado) => {
    if (!validado.ok || !validado.buffer) {
      return {
        nombre: validado.nombre || '(sin nombre)',
        estado: 'error' as const,
        motivo: validado.motivo ?? 'Validación fallida.',
      };
    }
    // Normalización a PNG 320×320 centrado (contain transparente / cover
    // centrado) + revalidación de peso/formato. Fallo POR ARCHIVO: no aborta
    // el lote (el resto de stickers continúa).
    const normalizado = await normalizarStickerABuffer(validado.buffer, validado.modo);
    if (!normalizado.ok || !normalizado.buffer) {
      return {
        nombre: validado.nombre,
        estado: 'error' as const,
        motivo: normalizado.motivo ?? 'La normalización a 320×320 falló.',
      };
    }
    let ultimoError: unknown = null;
    for (let intento = 0; intento < 2; intento += 1) {
      try {
        const sticker = await guild.stickers.create({
          file: normalizado.buffer,
          name: validado.nombre,
          description: validado.descripcion,
          tags: validado.tags,
          reason: `LOLSITO: carga masiva desde el panel /admin (${actor.nombre})`,
        });
        await dormir(PAUSA_ENTRE_CREACIONES_MS);
        return {
          nombre: validado.nombre,
          estado: 'creado' as const,
          id: sticker.id,
        };
      } catch (error) {
        ultimoError = error;
        const clasificacion = clasificarErrorCreacion(error);
        if (clasificacion.reintentar && intento === 0) {
          await dormir(clasificacion.retryAfterMs);
          continue;
        }
        await dormir(PAUSA_ENTRE_CREACIONES_MS);
        return {
          nombre: validado.nombre,
          estado: 'error' as const,
          motivo: clasificacion.motivo,
        };
      }
    }
    const clasificacion = clasificarErrorCreacion(ultimoError);
    return { nombre: validado.nombre, estado: 'error' as const, motivo: clasificacion.motivo };
  });

  const resumen = resumirLote(validados, resultados);
  await ctx.services.database.registrarAuditAdmin({
    actorId: actor.id,
    actorName: actor.nombre,
    action: 'carga_masiva_stickers',
    detailJson: { resumen, resultados, normalizacion: 'png_320x320_contain_o_cover' },
  });
  logger.info('Carga masiva de stickers desde el panel de administración', {
    actorId: actor.id,
    ...resumen,
  });

  sendJson(res, 200, { ok: true, resultados, resumen });
}

/**
 * `POST /api/admin/discord/soundboard-sounds`: crea sonidos del soundboard del
 * guild con `guild.soundboardSounds.create` (discord.js v14). Body:
 * `{ sonidos: [{ nombre?, nombreArchivo?, audioDataUrl, emoji? }] }`
 * (máx. `LOTE_MAX_ARCHIVOS`). Valida formato/tamaño por archivo, maneja
 * 400/403/429/503 con motivo por archivo, reintenta 429 una vez con
 * Retry-After y audita el lote.
 */
export async function handleAdminSoundboardSounds(
  ctx: WebContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const actor = requireAdmin(ctx, req);
  const client = ctx.client;
  if (!client) {
    throw new HttpError(503, 'discord_unavailable', 'El bot de Discord no está disponible.');
  }

  const body = await readJsonBody(req, ADMIN_MEDIA_MAX_BODY_BYTES);
  const bruto = body.sonidos ?? body.archivos;
  if (!Array.isArray(bruto) || bruto.length === 0) {
    throw new HttpError(400, 'lote_vacio', 'Se esperaba una lista "sonidos" con al menos un archivo.');
  }
  if (bruto.length > LOTE_MAX_ARCHIVOS) {
    throw new HttpError(
      400,
      'lote_demasiado_grande',
      `Máximo ${LOTE_MAX_ARCHIVOS} sonidos por lote (el resto, en otro lote).`,
    );
  }

  const guild = await client.guilds.fetch(ctx.config.discordGuildId);
  if (!guild) {
    throw new HttpError(404, 'guild_no_encontrado', 'No se pudo acceder al servidor configurado.');
  }

  const validados = bruto.map((campo) => {
    const registro = (campo ?? {}) as Record<string, unknown>;
    return validarSonidoDelLote(registro);
  });

  const resultados = await procesarLoteConCurrencia(validados, CONCURRENCIA_LOTE, async (validado) => {
    if (!validado.ok || !validado.buffer) {
      return {
        nombre: validado.nombre || '(sin nombre)',
        estado: 'error' as const,
        motivo: validado.motivo ?? 'Validación fallida.',
      };
    }
    let ultimoError: unknown = null;
    for (let intento = 0; intento < 2; intento += 1) {
      try {
        const sonido = await guild.soundboardSounds.create({
          file: validado.buffer,
          name: validado.nombre,
          contentType: validado.mime,
          ...(validado.emoji !== undefined ? { emojiName: validado.emoji } : {}),
          reason: `LOLSITO: carga masiva de soundboard desde el panel /admin (${actor.nombre})`,
        });
        await dormir(PAUSA_ENTRE_CREACIONES_MS);
        return {
          nombre: validado.nombre,
          estado: 'creado' as const,
          id: sonido.soundId,
        };
      } catch (error) {
        ultimoError = error;
        const clasificacion = clasificarErrorCreacion(error);
        if (clasificacion.reintentar && intento === 0) {
          await dormir(clasificacion.retryAfterMs);
          continue;
        }
        await dormir(PAUSA_ENTRE_CREACIONES_MS);
        return {
          nombre: validado.nombre,
          estado: 'error' as const,
          motivo: clasificacion.motivo,
        };
      }
    }
    const clasificacion = clasificarErrorCreacion(ultimoError);
    return { nombre: validado.nombre, estado: 'error' as const, motivo: clasificacion.motivo };
  });

  const resumen = resumirLote(validados, resultados);
  await ctx.services.database.registrarAuditAdmin({
    actorId: actor.id,
    actorName: actor.nombre,
    action: 'carga_masiva_sonidos',
    detailJson: { resumen, resultados },
  });
  logger.info('Carga masiva de sonidos de soundboard desde el panel de administración', {
    actorId: actor.id,
    ...resumen,
  });

  sendJson(res, 200, { ok: true, resultados, resumen });
}

/** Resumen numérico de un lote: totales + omitidos por validación previa. */
export function resumirLote(
  validados: readonly { ok: boolean }[],
  resultados: readonly ResultadoArchivoLote[],
): ResumenLote {
  const creados = resultados.filter((resultado) => resultado.estado === 'creado').length;
  const errores = resultados.filter((resultado) => resultado.estado === 'error').length;
  const omitidosValidacion = validados.filter((validado) => !validado.ok).length;
  return { total: validados.length, creados, errores, omitidosValidacion };
}
