import {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import {
  runForumGalleryBackfill,
  BACKFILL_DEFAULT_LIMIT,
} from '../services/forumBackfillService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';

/**
 * `/migrar-galeria` (solo administradores): backfill ÚNICO e idempotente del
 * historial de LOLSITO hacia el Canal de Foro en modo galería
 * (`FORUM_GALLERY_CHANNEL_ID`).
 *
 * Lee de Neon los registros históricos de `ai_roast_logs` aún sin
 * `forum_thread_id` en orden cronológico (`WHERE forum_thread_id IS NULL
 * ORDER BY created_at ASC`, `cantidad` opcional con default 30), los publica
 * en el foro con una pausa segura de 3000 ms entre hilos (rate limits de
 * Discord) y guarda el `forum_thread_id` tras cada creación exitosa.
 * Re-ejecutar nunca duplica: lo ya migrado queda fuera de la consulta.
 *
 * Equivalente CLI: `npm run backfill:forum [--limit=N]`.
 */

export const data = new SlashCommandBuilder()
  .setName('migrar-galeria')
  .setDescription(
    'Admin: migra al foro de galería los registros históricos de LOLSITO (backfill idempotente)',
  )
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addIntegerOption((option) =>
    option
      .setName('cantidad')
      .setDescription(
        `Máximo de registros históricos a migrar en esta ejecución (default ${BACKFILL_DEFAULT_LIMIT}; pausa de 3 s entre hilos)`,
      )
      .setRequired(false)
      .setMinValue(1)
      .setMaxValue(200),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({
      content: 'Este comando es exclusivo de administradores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Con el default (30) la ejecución tarda ~90 s (pausa de 3 s por hilo):
  // respuesta efímera diferida desde el inicio.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const limit = interaction.options.getInteger('cantidad') ?? BACKFILL_DEFAULT_LIMIT;
    const summary = await runForumGalleryBackfill(context, { limit });

    if (!summary.forumConfigured) {
      await interaction.editReply({
        content:
          '⚠️ `FORUM_GALLERY_CHANNEL_ID` no está configurado: no hay foro de galería al que migrar el historial.',
      });
      return;
    }

    const diagnostic = new EmbedBuilder()
      .setColor(summary.failed === 0 ? COLORS.win : COLORS.tilt)
      .setTitle('🗂️ /migrar-galeria — backfill del historial')
      .setDescription(
        [
          `📥 Registros leidos de Neon: **${summary.scanned}** (límite ${limit})`,
          `✅ Hilos creados en el foro: **${summary.published}**`,
          `❌ Fallos en esta ejecución: **${summary.failed}** (quedan pendientes)`,
          `⏳ Registros históricos aún por migrar: **${summary.remaining}**`,
          '',
          summary.remaining > 0
            ? 'Vuelve a ejecutar el comando (o `npm run backfill:forum`) para continuar: la migración es idempotente y nunca duplica.'
            : 'Historial completo: todos los registros de `ai_roast_logs` tienen su `forum_thread_id`. 🎉',
        ].join('\n'),
      )
      .setFooter({
        text: 'Pausa segura de 3000 ms entre hilos · menciones históricas sustituidas por GameName#TAG (sin pings).',
      })
      .setTimestamp();

    await interaction.editReply({ embeds: [diagnostic] });
    logger.info('[backfill] /migrar-galeria ejecutado', {
      adminId: interaction.user.id,
      ...summary,
    });
  } catch (error) {
    logger.error('[backfill] falló /migrar-galeria', { error });
    await interaction
      .editReply({
        content: `❌ Error en la migración: ${
          error instanceof Error ? error.message : String(error)
        }`,
      })
      .catch(() => undefined);
  }
}

export const command: SlashCommand = { data, execute };