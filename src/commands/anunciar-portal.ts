import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';

/**
 * `/anunciar-portal` — publicación ÚNICA del portal web LIGOLEYEN en el canal
 * de información (`config.infoChannelId`, que resuelve al canal fijo
 * `1557863302510411829` salvo override explícito por env).
 *
 * Diseño anti-#todos:
 * - Solo administradores (`default_member_permissions` + comprobación en
 *   tiempo de ejecución).
 * - NUNCA se ejecuta en el arranque del bot: el anuncio solo sale tras una
 *   ejecución explícita del comando Y la confirmación con botón
 *   (`anunciarportal:confirm`), con `allowedMentions: { parse: ['everyone'] }`
 *   y `@everyone` en el contenido del mensaje.
 * - Guard one-shot persistente en Neon (tabla `api_cache` vía `CacheService`):
 *   sobrevive a los redespliegues de Render, así un reinicio no permite
 *   repostar por accidente. La opción `repetir: True` (solo admins) es la
 *   única vía para publicar de nuevo.
 *
 * Ningún otro canal fijo se toca: el anuncio va exclusivamente al canal de
 * información.
 */

/** URL pública del portal web (mismo servicio de Render que aloja el bot). */
const PORTAL_URL = 'https://lolsitobot.onrender.com';

/** Oro #C8AA6E de la paleta Runaterra del portal (embed oscuro/dorado). */
const PORTAL_GOLD = 0xc8aa6e;

/** Clave del registro one-shot en `api_cache` (persistente en Neon). */
export const ONE_SHOT_CACHE_KEY = 'portal:announcement:v1';

/** El registro one-shot dura 1 año; tras eso, repostar ya no está bloqueado. */
export const ONE_SHOT_TTL_SECONDS = 365 * 24 * 60 * 60;

/** Registro de la última publicación (para el aviso de «ya anunciado»). */
export interface OneShotRecord {
  announcedAt: string;
  channelId: string;
  messageId: string;
}

export const data = new SlashCommandBuilder()
  .setName('anunciar-portal')
  .setDescription(
    'Publica el anuncio one-shot del portal web LIGOLEYEN con @everyone en el canal de información',
  )
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addBooleanOption((option) =>
    option
      .setName('repetir')
      .setDescription(
        'Permite volver a publicar aunque el anuncio ya se haya enviado (evita el one-shot)',
      ),
  );

/**
 * Contenido del mensaje: `@everyone` explícito + enlace al portal. Exportado
 * para que el fallback CLI (`npm run announce:portal`) publique exactamente el
 * mismo mensaje que el comando slash.
 */
export function buildAnnouncementContent(): string {
  return (
    '@everyone\n\n' +
    '🌌 **LIGOLEYEN ya tiene portal web** — rankings en vivo, Clash 5/5, llaves y premios, todo en Runaterra:\n' +
    `👉 ${PORTAL_URL}`
  );
}

/**
 * Embed oscuro/dorado con las cuatro secciones del portal. Exportado para el
 * fallback CLI (`npm run announce:portal`): mismo embed que el comando slash.
 */
export function buildPortalAnnouncementEmbed(): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(PORTAL_GOLD)
    .setURL(PORTAL_URL)
    .setTitle('⚔️ LIGOLEYEN — Portal web de Runaterra')
    .setDescription(
      '**La Grieta ya tiene página oficial.** Entrá, revisá tu vínculo y dejá tu estandarte listo para el próximo Clash.\n\n' +
        `👉 **[Entrar al portal](${PORTAL_URL})**`,
    )
    .addFields(
      {
        name: '📊 Portal y Rankings',
        value:
          'SoloQ/Flex, LP, rachas de derrotas y muro de posts con imágenes de Cloudinary.',
        inline: false,
      },
      {
        name: '🛡️ Equipo (Clash 5/5)',
        value:
          '5 estandartes interactivos con confirmación por Discord OAuth2 y anuncio con póster al completarse.',
        inline: false,
      },
      {
        name: '🗝️ Llave, Ganadores y Premios',
        value: 'Cruces (incluyendo duelos 1v1 ARAM), podios y recompensas.',
        inline: false,
      },
      {
        name: '🚀 Cómo empezar',
        value: 'Entra con Discord, revisa tu vínculo de Riot ID y confirma tu línea.',
        inline: false,
      },
    )
    .setFooter({ text: 'LOLSITO · Portal LIGOLEYEN — anuncio generado por /anunciar-portal' })
    .setTimestamp();
}

/** Fecha legible (America/Bogota) del registro one-shot. */
function formatAnnouncedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('es-CO', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'America/Bogota',
  }).format(date);
}

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  // 1) Solo administradores del servidor (doble guarda: flag de Discord + runtime).
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({
      content: '⛔ Este comando es solo para administradores del servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const repetir = interaction.options.getBoolean('repetir') ?? false;

  // 2) Guard one-shot (persistente en Neon): sin `repetir`, un anuncio ya
  //    publicado bloquea nuevas publicaciones aunque Render se haya redesplegado.
  if (!repetir) {
    const previous = await context.cache.get<OneShotRecord>(ONE_SHOT_CACHE_KEY).catch(() => null);
    if (previous) {
      const when = previous.announcedAt ? ` el ${formatAnnouncedAt(previous.announcedAt)}` : '';
      await interaction.reply({
        content:
          `⚠️ El anuncio del portal **ya fue publicado**${when} (mensaje \`${previous.messageId}\` en <#${previous.channelId}>). ` +
          'Si de verdad necesitás repostarlo con @everyone, volvé a ejecutar `/anunciar-portal` con la opción `repetir: True`.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  }

  // 3) Vista previa efímera + confirmación con botón: el @everyone solo sale
  //    si un admin pulsa «PUBLICAR AHORA» (nunca por un enter accidental).
  const confirmId = repetir ? 'anunciarportal:confirm-repetir' : 'anunciarportal:confirm';
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(confirmId)
      .setLabel('📢 PUBLICAR AHORA (@everyone)')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('anunciarportal:cancel')
      .setLabel('Cancelar')
      .setStyle(ButtonStyle.Secondary),
  );

  await interaction.reply({
    content:
      `Vista previa del anuncio que se enviará a <#${context.config.infoChannelId}> con **@everyone**:\n\n` +
      `🔗 ${PORTAL_URL}`,
    embeds: [buildPortalAnnouncementEmbed()],
    components: [row],
    flags: MessageFlags.Ephemeral,
  });
}

/**
 * Botones de confirmación del anuncio (dispatch desde `index.ts` con el prefijo
 * `anunciarportal:`). Publica el mensaje con `@everyone` + embed SOLO bajo
 * ejecución explícita del administrador que pidió la vista previa.
 */
export async function handleAnunciarPortalButton(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  if (
    !interaction.inGuild() ||
    !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
  ) {
    await interaction
      .reply({
        content: '⛔ Este anuncio es solo para administradores del servidor.',
        flags: MessageFlags.Ephemeral,
      })
      .catch(() => undefined);
    return;
  }

  if (interaction.customId === 'anunciarportal:cancel') {
    await interaction.update({
      content: '🚫 Anuncio cancelado: no se publicó nada en el canal de información.',
      embeds: [],
      components: [],
    });
    return;
  }

  const permitirRepetir = interaction.customId === 'anunciarportal:confirm-repetir';
  await interaction.deferUpdate();

  try {
    const channelId = context.config.infoChannelId;
    const channel = await context.client.channels.fetch(channelId);
    if (!channel || !channel.isSendable()) {
      await interaction.editReply({
        content: `❌ No pude acceder al canal de información (<#${channelId}>). Revisa los logs en Render.`,
        embeds: [],
        components: [],
      });
      return;
    }

    // Publicación real: @everyone en el contenido + parse explícito.
    const message = await channel.send({
      content: buildAnnouncementContent(),
      embeds: [buildPortalAnnouncementEmbed()],
      allowedMentions: { parse: ['everyone'] },
    });

    // Registro one-shot persistente (Neon `api_cache`): sobrevive a los
    // redespliegues de Render. Si falla el guard, el anuncio YA se publicó:
    // solo se loguea (repetirlo es decisión consciente del admin).
    await context.cache
      .set(
        ONE_SHOT_CACHE_KEY,
        {
          announcedAt: new Date().toISOString(),
          channelId: message.channelId,
          messageId: message.id,
        },
        ONE_SHOT_TTL_SECONDS,
      )
      .catch((error: unknown) =>
        logger.warn('[portal] no se pudo guardar el registro one-shot del anuncio', { error }),
      );

    logger.info('[portal] anuncio one-shot del portal publicado', {
      channelId: message.channelId,
      messageId: message.id,
      repetir: permitirRepetir,
      executedBy: interaction.user.id,
    });

    const guildId = interaction.guildId ?? context.config.discordGuildId;
    await interaction.editReply({
      content:
        `✅ Anuncio publicado con @everyone en <#${message.channelId}> · ` +
        `[ver mensaje](https://discord.com/channels/${guildId}/${message.channelId}/${message.id})`,
      embeds: [],
      components: [],
    });
  } catch (error) {
    logger.error('[portal] falló el anuncio one-shot del portal', { error });
    await interaction
      .editReply({
        content: `❌ Error al publicar el anuncio: ${
          error instanceof Error ? error.message : String(error)
        }`,
        embeds: [],
        components: [],
      })
      .catch(() => undefined);
  }
}

export const command: SlashCommand = { data, execute };