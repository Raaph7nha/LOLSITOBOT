import { createHash } from 'node:crypto';
import {
  ApplicationCommandOptionType,
  EmbedBuilder,
  PermissionFlagsBits,
  type Guild,
} from 'discord.js';
import { commands } from '../commands/index.js';
import { COLORS } from '../config/constants.js';
import type { BotContext } from '../types/bot.js';
import { getDiscordErrorCode } from './discordEventService.js';
import { logger } from '../utils/logger.js';

/**
 * Guía del servidor + catálogo dinámico de slash commands en el canal de
 * información (por defecto `1557863302510411829`, override opcional por
 * `INFO_CHANNEL_ID`).
 *
 * El catálogo se genera leyendo el registro REAL de comandos (`.toJSON()`),
 * así que se actualiza solo cuando cambia un comando (nombre, descripción u
 * opciones). El mensaje vivo persiste en `server_info_state`: la mención
 * `@everyone` se envía UNA sola vez (primera publicación) y las
 * actualizaciones posteriores editan el mensaje en silencio (solo si cambió el
 * hash SHA-256 del contenido o el mensaje fue borrado).
 */

/** Límites de Discord para el contenido de los embeds. */
const MAX_EMBED_DESCRIPTION_CHARS = 4096;
const MAX_EMBED_FIELD_VALUE_CHARS = 1024;

/** Opción de un comando tal como la serializa la API (`.toJSON()`). */
interface CommandOptionJson {
  name: string;
  description?: string;
  required?: boolean;
  /** 1 = SubCommand, 2 = SubCommandGroup; el resto son opciones hoja. */
  type?: number;
  options?: CommandOptionJson[];
}

/** Comando tal como la serializa la API (`.toJSON()`). */
interface CommandJson {
  name: string;
  description?: string;
  options?: CommandOptionJson[];
  default_member_permissions?: string;
}

/** ¿El comando exige Administrator por defecto (`default_member_permissions`)? */
function isAdminCommand(command: CommandJson): boolean {
  const raw = command.default_member_permissions;
  if (!raw) return false;
  try {
    return (
      (BigInt(raw) & PermissionFlagsBits.Administrator) === PermissionFlagsBits.Administrator
    );
  } catch {
    return false;
  }
}

/** Sintaxis de una opción hoja: `<name>` si es requerida, `[name]` si no. */
function optionSyntax(option: CommandOptionJson): string {
  return option.required ? `<${option.name}>` : `[${option.name}]`;
}

function isSubcommandOption(option: CommandOptionJson): boolean {
  return (
    option.type === ApplicationCommandOptionType.Subcommand ||
    option.type === ApplicationCommandOptionType.SubcommandGroup
  );
}

function formatCommandLine(syntax: string, description?: string): string {
  return description ? `\`${syntax}\` — ${description}` : `\`${syntax}\``;
}

/**
 * Líneas de sintaxis de un comando. Los comandos con subcomandos se expanden
 * uno por línea (`/comando subcomando <opcional>`), con la descripción del
 * subcomando (o la del comando como respaldo).
 */
function commandLines(command: CommandJson): string[] {
  const options = command.options ?? [];
  const subcommands = options.filter(isSubcommandOption);

  if (subcommands.length === 0) {
    const syntax = [`/${command.name}`, ...options.map(optionSyntax)].join(' ');
    return [formatCommandLine(syntax, command.description)];
  }

  return subcommands.map((sub) => {
    const syntax = [
      `/${command.name}`,
      sub.name,
      ...(sub.options ?? []).map(optionSyntax),
    ].join(' ');
    return formatCommandLine(syntax, sub.description ?? command.description);
  });
}

/** Ajusta una lista de líneas al límite de caracteres de Discord (con `…`). */
function fitLines(lines: readonly string[], maxChars: number): string {
  let out = '';
  for (const line of lines) {
    const candidate = out ? `${out}\n${line}` : line;
    if (candidate.length > maxChars) {
      return out ? `${out}\n…` : '…';
    }
    out = candidate;
  }
  return out;
}

/** Embed 1 — Bienvenida y guía de LIGOLEYEN (vinculación, canales y reglas). */
function buildWelcomeGuideEmbed(): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('👋 ¡Bienvenido/a a LIGOLEYEN!')
    .setDescription(
      [
        'Somos **LIGOLEYEN**, la comunidad de **League of Legends (LAN)**: partidas, builds, rankings y Clash.',
        '',
        '**🔗 ¿Cómo empezar?**',
        '1. Vincula tu cuenta de Riot con `/vincular Nombre#TAG` (o responde al bot por DM con tu Riot ID).',
        '2. Recibirás el rol de verificado y los roles de tu rango, línea y campeón main.',
        '3. Explora el servidor con `/stacks`, `/perfil`, `/build`, `/leaderboard`, `/buscar-team` y `/buscar-equipo`.',
        '',
        '**📌 Canales principales**',
        '• `#roles` — elige tus roles y notificaciones.',
        '• `#chat-ligoleyen` — el chat general de la comunidad.',
        '• `#comandos-bot` — comandos del bot y actividad.',
        '• `#anuncios-lolsito` — anuncios y novedades del bot.',
        '• `#clash-torneos` — Clash y eventos personalizados.',
        '',
        '**📜 Reglas básicas**',
        '1. Respeta a todos: cero insultos, acoso o contenido ofensivo.',
        '2. Sin spam, flood ni publicidad no autorizada.',
        '3. Usa cada canal para su propósito.',
        '4. ¡Diviértete y que gane el mejor! 🏆',
      ].join('\n'),
    )
    .setFooter({
      text: 'Guía del servidor · se actualiza sola cuando cambian los comandos',
    })
    .setTimestamp(new Date());
}

/** Embed 2 — Catálogo dinámico de comandos (miembros) + sección de admins. */
function buildCommandsEmbed(boards: readonly CommandJson[]): EmbedBuilder {
  const memberLines: string[] = [];
  const adminLines: string[] = [];

  for (const command of boards) {
    const lines = commandLines(command);
    if (isAdminCommand(command)) adminLines.push(...lines);
    else memberLines.push(...lines);
  }

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle('🤖 Comandos de LOLSITO')
    .setDescription(
      fitLines(
        [
          'Estos son todos los comandos disponibles. Sintaxis: `<requerida>` / `[opcional]`.',
          '',
          ...memberLines,
        ],
        MAX_EMBED_DESCRIPTION_CHARS - 20,
      ),
    )
    .setFooter({ text: 'El catálogo se genera en vivo desde el registro de comandos del bot' })
    .setTimestamp(new Date());

  if (adminLines.length > 0) {
    embed.addFields({
      name: '🛡️ Administración (requiere permiso de administrador)',
      value: fitLines(adminLines, MAX_EMBED_FIELD_VALUE_CHARS - 20),
      inline: false,
    });
  }

  return embed;
}

/**
 * Genera los 2 embeds de la guía a partir del arreglo REAL de slash commands
 * registrados (`.toJSON()`), ordenados alfabéticamente.
 */
export function buildInfoBoardEmbeds(): EmbedBuilder[] {
  const boards: CommandJson[] = commands
    .map((command) => command.data.toJSON() as CommandJson)
    .sort((a, b) => a.name.localeCompare(b.name));
  return [buildWelcomeGuideEmbed(), buildCommandsEmbed(boards)];
}

/**
 * Hash SHA-256 del contenido ESTABLE de los embeds (título, descripción,
 * campos, footer y color — sin timestamps ni otros datos volátiles) para
 * decidir si toca editar el mensaje vivo.
 */
export function hashInfoBoard(embeds: readonly EmbedBuilder[]): string {
  const stable = embeds.map((embed) => {
    const data = embed.toJSON() as {
      title?: string;
      description?: string;
      color?: number;
      footer?: { text?: string };
      fields?: Array<{ name?: string; value?: string; inline?: boolean }>;
    };
    return {
      title: data.title ?? '',
      description: data.description ?? '',
      color: data.color ?? 0,
      footer: data.footer?.text ?? '',
      fields: (data.fields ?? []).map(
        (field) => `${field.name ?? ''}=${field.value ?? ''}:${field.inline ? 1 : 0}`,
      ),
    };
  });
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

/**
 * Publica (o actualiza en silencio) la guía del servidor + el catálogo
 * dinámico de comandos en el canal de información:
 *
 * 1. Sin fila previa o con `initial_announced = false` → mensaje inicial con
 *    `content: '@everyone'` y `allowedMentions: { parse: ['everyone'] }`; se
 *    guardan `message_id`, `content_hash` e `initial_announced = true`.
 * 2. Ya anunciado → edita el mensaje en SOLO silencio (sin `@everyone`) si el
 *    hash cambió, o lo repostar sin mención si el mensaje fue borrado; si el
 *    hash no cambió y el mensaje existe, no hace nada.
 *
 * Nunca lanza: `50013` (Missing Permissions) y otros fallos quedan en WARN,
 * sin romper el arranque.
 */
export async function publishServerInfoBoard(
  context: BotContext,
  guild: Guild,
): Promise<void> {
  const channelId = context.config.infoChannelId;
  try {
    // Sin estado previo legible no se publica: evita un @everyone duplicado si
    // la BD falla justo después del envío inicial.
    let state;
    try {
      state = await context.database.getServerInfoState(guild.id);
    } catch (error) {
      logger.warn(
        'No se pudo leer server_info_state; se omite la guía del servidor (evita @everyone duplicado)',
        { guildId: guild.id, error },
      );
      return;
    }

    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isSendable()) {
      logger.warn('Canal de información no disponible; no se publicó la guía del servidor', {
        guildId: guild.id,
        channelId,
      });
      return;
    }

    const embeds = buildInfoBoardEmbeds();
    const contentHash = hashInfoBoard(embeds);

    // 1) Primera publicación (o fila previa sin announce): con @everyone.
    if (!state || !state.initialAnnounced) {
      const message = await channel.send({
        content: '@everyone',
        embeds,
        allowedMentions: { parse: ['everyone'] },
      });
      await context.database.setServerInfoState({
        guildId: guild.id,
        channelId,
        messageId: message.id,
        contentHash,
        initialAnnounced: true,
      });
      logger.info('Guía del servidor publicada por primera vez (con @everyone)', {
        guildId: guild.id,
        channelId,
        messageId: message.id,
      });
      return;
    }

    // 2) Ya anunciada: editar en silencio solo si el contenido cambió.
    if (state.messageId) {
      const message = await channel.messages.fetch(state.messageId).catch(() => null);
      if (message) {
        if (state.contentHash === contentHash) return; // nada que hacer
        await message.edit({
          content: '',
          embeds,
          allowedMentions: { parse: [] },
        });
        await context.database.setServerInfoState({
          guildId: guild.id,
          channelId,
          messageId: message.id,
          contentHash,
          initialAnnounced: true,
        });
        logger.info('Guía del servidor actualizada en silencio', {
          guildId: guild.id,
          channelId,
          messageId: message.id,
        });
        return;
      }
    }

    // 3) El mensaje fue borrado: repostar SIN @everyone.
    const message = await channel.send({
      embeds,
      allowedMentions: { parse: [] },
    });
    await context.database.setServerInfoState({
      guildId: guild.id,
      channelId,
      messageId: message.id,
      contentHash,
      initialAnnounced: true,
    });
    logger.info('Guía del servidor repostada (el mensaje anterior fue borrado), sin @everyone', {
      guildId: guild.id,
      channelId,
      messageId: message.id,
    });
  } catch (error) {
    const code = getDiscordErrorCode(error);
    if (code === 50013) {
      logger.warn(
        'Sin permisos (50013) para publicar la guía del servidor; revisa los permisos del bot en el canal de información',
        { guildId: guild.id, channelId },
      );
      return;
    }
    logger.warn('No se pudo publicar/actualizar la guía del servidor', {
      guildId: guild.id,
      channelId,
      error,
    });
  }
}
