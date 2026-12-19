import {
  ChannelType,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  type Guild,
} from 'discord.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/**
 * Eventos nativos de Discord (GuildScheduledEvent) para Clash y eventos
 * personalizados.
 *
 * Todas las operaciones son «best effort»: cualquier fallo —incluidos los
 * códigos de Discord 50013 (Missing Permissions) y 10070 (Unknown Guild
 * Scheduled Event)— se loguea como WARN y NUNCA rompe el flujo principal
 * (p. ej. el aviso con botones publicado en el hub de eventos).
 *
 * Los horarios llegan en epoch ms: los comandos ya los parsean como hora
 * America/Bogota (`parseBogotaDateTime`), así que Discord recibe el instante
 * correcto en UTC.
 */

/** Códigos de error de Discord tolerados al operar eventos nativos. */
const TOLERATED_ERROR_CODES: readonly number[] = [
  50013, // Missing Permissions
  10070, // Unknown Guild Scheduled Event
];

/** Duración por defecto de un evento nativo (minutos). */
const DEFAULT_EVENT_DURATION_MINUTES = 180;

/** Límites que impone Discord para nombre, ubicación y descripción. */
const MAX_EVENT_NAME_LENGTH = 100;
const MAX_EVENT_LOCATION_LENGTH = 100;
const MAX_EVENT_DESCRIPTION_LENGTH = 1000;

/** Ubicación por defecto de los eventos External. */
const DEFAULT_EVENT_LOCATION = 'LoL Friends · hora Colombia (America/Bogota)';

export interface GuildScheduledEventOptions {
  /** Nombre del evento (se trunca a 100 caracteres). */
  name: string;
  /** Inicio en epoch ms (el comando ya lo parseó como America/Bogota). */
  startsAtMs: number;
  /** Duración en minutos (por defecto 180). */
  durationMinutes?: number;
  description?: string | null;
  /**
   * Canal de voz válido → evento `Voice` ligado a él. Si es null o no existe
   * como canal de voz, se crea `External` con `location` descriptiva.
   */
  voiceChannelId?: string | null;
  /** Ubicación descriptiva para eventos External. */
  location?: string | null;
}

export interface UpdatesGuildScheduledEvent {
  name?: string;
  description?: string | null;
  startsAtMs?: number;
  durationMinutes?: number;
  voiceChannelId?: string | null;
  location?: string | null;
}

export interface CreatedGuildScheduledEvent {
  eventId: string;
  url: string;
}

/** URL pública de un evento nativo de Discord. */
export function scheduledEventUrl(guildId: string, eventId: string): string {
  return `https://discord.com/events/${guildId}/${eventId}`;
}

/**
 * Extrae el código numérico de un error de Discord (`DiscordAPIError.code`),
 * p. ej. 10008 (Unknown Message), 10070 (Unknown Guild Scheduled Event) o
 * 50013 (Missing Permissions). Devuelve null si no trae código.
 */
export function getDiscordErrorCode(error: unknown): number | null {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isFinite(code)) return code;
  }
  return null;
}

function logEventError(
  action: 'crear' | 'actualizar' | 'eliminar',
  guild: Guild,
  error: unknown,
): void {
  const code = getDiscordErrorCode(error);
  if (code !== null && TOLERATED_ERROR_CODES.includes(code)) {
    logger.warn(`Discord rechazó ${action} el evento nativo (código tolerado; el flujo continúa)`, {
      guildId: guild.id,
      code,
    });
    return;
  }
  logger.warn(`No se pudo ${action} el evento nativo de Discord`, {
    guildId: guild.id,
    error,
  });
}

/** Resuelve un canal de voz (caché → fetch). Null si no existe o no es de voz. */
async function resolveVoiceChannelId(
  guild: Guild,
  voiceChannelId: string | null | undefined,
): Promise<string | null> {
  if (!voiceChannelId) return null;
  const channel =
    guild.channels.cache.get(voiceChannelId) ??
    (await guild.channels.fetch(voiceChannelId).catch(() => null));
  if (!channel || channel.type !== ChannelType.GuildVoice) return null;
  return channel.id;
}

function buildBasePayload(options: {
  name: string;
  startsAtMs: number;
  durationMinutes?: number;
  description?: string | null;
}): {
  name: string;
  scheduledStartTime: Date;
  scheduledEndTime: Date;
  privacyLevel: GuildScheduledEventPrivacyLevel;
  description: string | undefined;
} {
  const durationMs = (options.durationMinutes ?? DEFAULT_EVENT_DURATION_MINUTES) * 60_000;
  return {
    name: truncate(options.name, MAX_EVENT_NAME_LENGTH),
    scheduledStartTime: new Date(options.startsAtMs),
    scheduledEndTime: new Date(options.startsAtMs + durationMs),
    privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
    description: options.description
      ? truncate(options.description, MAX_EVENT_DESCRIPTION_LENGTH)
      : undefined,
  };
}

/**
 * Crea un evento nativo de Discord en el guild. Si se pasa un canal de voz
 * válido lo crea como `Voice` ligado al canal; si no, como `External` con una
 * ubicación descriptiva. Nunca lanza: ante cualquier fallo loguea WARN y
 * devuelve null (el llamador sigue con el aviso normal en el hub).
 */
export async function createGuildScheduledEvent(
  guild: Guild,
  options: GuildScheduledEventOptions,
): Promise<CreatedGuildScheduledEvent | null> {
  try {
    const voiceChannelId = await resolveVoiceChannelId(guild, options.voiceChannelId);
    const base = buildBasePayload(options);

    const event = voiceChannelId
      ? await guild.scheduledEvents.create({
          ...base,
          entityType: GuildScheduledEventEntityType.Voice,
          channel: voiceChannelId,
        })
      : await guild.scheduledEvents.create({
          ...base,
          entityType: GuildScheduledEventEntityType.External,
          entityMetadata: {
            location: truncate(
              options.location ?? DEFAULT_EVENT_LOCATION,
              MAX_EVENT_LOCATION_LENGTH,
            ),
          },
        });

    logger.info('Evento nativo de Discord creado', {
      guildId: guild.id,
      eventId: event.id,
      name: base.name,
      entityType: voiceChannelId ? 'Voice' : 'External',
    });
    return { eventId: event.id, url: scheduledEventUrl(guild.id, event.id) };
  } catch (error) {
    logEventError('crear', guild, error);
    return null;
  }
}

/**
 * Actualiza un evento nativo existente (nombre, horario, descripción o
 * canal/ubicación). Nunca lanza: devuelve false si falla (p. ej. 10070 cuando
 * el evento ya no existe) o si no llegó ningún cambio.
 */
export async function updateGuildScheduledEvent(
  guild: Guild,
  eventId: string,
  updates: UpdatesGuildScheduledEvent,
): Promise<boolean> {
  try {
    const payload: {
      name?: string;
      description?: string;
      scheduledStartTime?: Date;
      scheduledEndTime?: Date;
      entityType?: GuildScheduledEventEntityType;
      channel?: string;
      entityMetadata?: { location: string };
    } = {};

    if (updates.name) payload.name = truncate(updates.name, MAX_EVENT_NAME_LENGTH);
    if (updates.description) {
      payload.description = truncate(updates.description, MAX_EVENT_DESCRIPTION_LENGTH);
    }
    if (updates.startsAtMs !== undefined) {
      const durationMs =
        (updates.durationMinutes ?? DEFAULT_EVENT_DURATION_MINUTES) * 60_000;
      payload.scheduledStartTime = new Date(updates.startsAtMs);
      payload.scheduledEndTime = new Date(updates.startsAtMs + durationMs);
    }
    if (updates.voiceChannelId !== undefined || updates.location !== undefined) {
      const voiceChannelId = await resolveVoiceChannelId(
        guild,
        updates.voiceChannelId ?? null,
      );
      if (voiceChannelId) {
        payload.entityType = GuildScheduledEventEntityType.Voice;
        payload.channel = voiceChannelId;
      } else {
        payload.entityType = GuildScheduledEventEntityType.External;
        payload.entityMetadata = {
          location: truncate(
            updates.location ?? DEFAULT_EVENT_LOCATION,
            MAX_EVENT_LOCATION_LENGTH,
          ),
        };
      }
    }

    if (Object.keys(payload).length === 0) return false;
    await guild.scheduledEvents.edit(eventId, payload);
    logger.info('Evento nativo de Discord actualizado', {
      guildId: guild.id,
      eventId,
      fields: Object.keys(payload),
    });
    return true;
  } catch (error) {
    logEventError('actualizar', guild, error);
    return false;
  }
}

/**
 * Elimina un evento nativo de Discord. Nunca lanza: los códigos 10070
 * (evento ya inexistente) y 50013 (sin permisos) se toleran con WARN.
 * Devuelve true si la eliminación fue aceptada por Discord.
 */
export async function deleteGuildScheduledEvent(
  guild: Guild,
  eventId: string,
): Promise<boolean> {
  try {
    await guild.scheduledEvents.delete(eventId);
    logger.info('Evento nativo de Discord eliminado', {
      guildId: guild.id,
      eventId,
    });
    return true;
  } catch (error) {
    logEventError('eliminar', guild, error);
    return false;
  }
}
