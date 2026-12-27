import {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { UserAlertMode } from '../types/app.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';

/**
 * `/alertas`: preferencias PERSONALES (efímeras) del sistema anti-spam de las
 * alertas automáticas de LOLSITO (`linked_users.alert_mode`):
 *
 * - `normal`: alertas públicas con mención (comportamiento histórico), sujetas
 *   a cooldown por trigger, cupo de 24 h, límite del canal y digest
 *   nocturno/anti-spotlight.
 * - `quiet`: nunca alertas sueltas con mención; los eventos se acumulan en
 *   `pending_digest_events` y salen solo en el digest resumen (sin menciones).
 * - `off`: sin alertas públicas (se descartan limpiamente y se borran sus
 *   eventos pendientes de digest).
 *
 * Solo afecta al flujo AUTOMÁTICO (matchWorker → roastService); el modo manual
 * `/comentario` es una prueba explícita y no se rige por esta preferencia.
 */

const MODE_DESCRIPTIONS: Record<UserAlertMode, string> = {
  normal:
    'Alertas públicas con mención en #reportes-lolsito (comportamiento por defecto), sujetas a cooldown, cupo de 24 h y digest nocturno.',
  quiet:
    'Sin alertas sueltas con mención: los eventos se acumulan y se publican solo en el digest resumen, sin menciones crudas.',
  off: 'Sin alertas públicas de LOLSITO: los eventos detectados se descartan limpiamente.',
};

export const data = new SlashCommandBuilder()
  .setName('alertas')
  .setDescription('Administra tus preferencias de alertas automáticas de LOLSITO (roasts y digest)')
  .addStringOption((option) =>
    option
      .setName('modo')
      .setDescription('normal = con mención · quiet = solo digest sin menciones · off = sin alertas públicas')
      .addChoices(
        { name: 'normal', value: 'normal' },
        { name: 'quiet', value: 'quiet' },
        { name: 'off', value: 'off' },
      )
      .setRequired(true),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const usuario = await context.database.getLinkedUserByDiscordId(interaction.user.id);
    if (!usuario) {
      await interaction.editReply({
        content:
          '⚠️ No tienes ninguna cuenta de Riot vinculada. Usa `/vincular Nombre#TAG` primero y vuelve a intentarlo.',
      });
      return;
    }

    const modo = interaction.options.getString('modo', true) as UserAlertMode;
    const modoAnterior = usuario.alertMode;

    // `off`: además de guardar la preferencia, se borran sus eventos pendientes
    // de digest (quien apaga sus alertas no debe aparecer en próximos digests).
    if (modo === 'off') {
      const borrados = await context.database.deletePendingDigestEventsByUser(interaction.user.id);
      if (borrados > 0) {
        logger.info('[alerts] eventos pendientes de digest borrados por preferencia off', {
          discordId: interaction.user.id,
          removed: borrados,
        });
      }
    }

    await context.database.setLinkedUserAlertMode(interaction.user.id, modo);
    logger.info('[alerts] preferencia de alertas actualizada', {
      discordId: interaction.user.id,
      previousMode: modoAnterior,
      modo,
    });

    const diagnostic = new EmbedBuilder()
      .setColor(COLORS.info)
      .setTitle('🔕 /alertas — preferencia actualizada')
      .setDescription(
        `Modo anterior: \`${modoAnterior}\` → **nuevo modo: \`${modo}\`**\n\n${MODE_DESCRIPTIONS[modo]}`,
      )
      .setFooter({
        text: 'Preferencia personal (solo el flujo automático; /comentario es una prueba manual).',
      })
      .setTimestamp();

    await interaction.editReply({ embeds: [diagnostic] });
  } catch (error) {
    logger.error('[alerts] falló /alertas', { error });
    await interaction
      .editReply({
        content: `❌ Error al actualizar tu preferencia: ${
          error instanceof Error ? error.message : String(error)
        }`,
      })
      .catch(() => undefined);
  }
}

export const command: SlashCommand = { data, execute };
