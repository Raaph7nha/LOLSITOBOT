import {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS, REPORTES_LOLSITO_CHANNEL_ID } from '../config/constants.js';
import { generateRoastContent } from '../services/geminiService.js';
import {
  buildFallbackRoastText,
  buildGeneralRoastContext,
  detectRoastTrigger,
  sendRoastMessage,
  TRIGGER_LABELS,
  triggerStreakText,
  type RoastContext,
} from '../services/roastService.js';
import type { ForumCardStats } from '../services/forumCardFormatter.js';
import type { MatchPerformance, MatchReportRow } from '../types/app.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { MatchDetails } from '../types/riot.js';
import { logger } from '../utils/logger.js';
import { queueLabel } from '../utils/format.js';
import { extractMatchPerformance } from '../utils/matchStats.js';
import { pickRandom } from '../utils/text.js';

/**
 * `/comentario`: modo MANUAL de prueba del sistema de comentarios sarcásticos
 * del canal de reportes. Analiza las últimas 5 partidas reales del jugador en la
 * Riot API (Match-V5), detecta la situación (o arma un contexto general), y
 * reutiliza EXACTAMENTE el mismo generador de texto (`GEMINI_TEXT_MODEL`,
 * default `gemini-3.5-flash-lite`, con fallback local) y el mismo pipeline de
 * imagen (caché Neon/Cloudinary → Cloudflare Workers AI → Cloudinary → Data
 * Dragon) del sistema automático.
 *
 * A diferencia del flujo automático, este comando NO aplica el cooldown de
 * 1 hora ni el dedup por `match_id`, y NO registra en `ai_roast_logs`: permite
 * pruebas seguidas sin bloqueos. La publicación final sale en el canal fijo
 * de reportes LOLSITO (`1557880079407906909`) y, de forma opcional
 * (`FORUM_GALLERY_CHANNEL_ID`), como tarjeta "🎯 /comentario" en la galería
 * del Canal de Foro. La respuesta efímera muestra un diagnóstico completo al
 * ejecutante.
 */

/** Partidas reales (Match-V5) analizadas por `/comentario`. */
const RECENT_MATCHES_TO_SCAN = 5;

/** Etiquetas de la fuente de imagen para el diagnóstico efímero. */
const IMAGE_SOURCE_LABELS: Record<'cache' | 'cloudflare' | 'datadragon', string> = {
  cache: 'cache (Neon `event_banners` → URL de Cloudinary, al instante)',
  cloudflare: 'cloudflare (Workers AI `flux-1-schnell` → subida a Cloudinary)',
  datadragon: 'ddragon (splash art oficial de Riot Data Dragon)',
};

export const data = new SlashCommandBuilder()
  .setName('comentario')
  .setDescription(
    'Genera un comentario sarcástico con IA sobre un jugador vinculado aleatorio (o elegido)',
  )
  .addUserOption((option) =>
    option
      .setName('usuario')
      .setDescription('Jugador vinculado sobre quien probar (si se omite, se elige uno al azar)')
      .setRequired(false),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  // Gemini (texto) + Cloudflare Workers AI (imagen) + Cloudinary (subida)
  // pueden tardar unos segundos: respuesta efímera diferida desde el inicio.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    // 1) Jugador objetivo: el elegido por opción o uno aleatorio de los vinculados.
    const target = interaction.options.getUser('usuario');
    const linkedUsers = await context.database.listLinkedUsers();

    if (!target && linkedUsers.length === 0) {
      await interaction.editReply({
        content:
          '⚠️ No hay cuentas de Riot vinculadas en la base de datos. Alguien debe usar `/vincular Nombre#TAG` primero.',
      });
      return;
    }

    const user = target
      ? await context.database.getLinkedUserByDiscordId(target.id)
      : pickRandom(linkedUsers);

    if (!user) {
      await interaction.editReply({
        content: `⚠️ <@${target?.id}> no tiene ninguna cuenta de Riot vinculada. Que use \`/vincular Nombre#TAG\` y vuelve a intentarlo.`,
      });
      return;
    }

    // 2) Últimas 5 partidas reales (Match-V5): clasificatorias y, si no hay,
    //    cualquier cola reciente.
    let matchIds = await context.riot.getRankedMatchIds(user.puuid, RECENT_MATCHES_TO_SCAN, {
      fresh: true,
    });
    if (matchIds.length === 0) {
      matchIds = await context.riot.getRecentMatchIds(user.puuid, RECENT_MATCHES_TO_SCAN, {
        fresh: true,
      });
    }
    if (matchIds.length === 0) {
      await interaction.editReply({
        content: `⚠️ **${user.gameName}#${user.tagLine}** no tiene partidas recientes en la Riot API.`,
      });
      return;
    }

    const scanned: Array<{ match: MatchDetails; performance: MatchPerformance }> = [];
    for (const matchId of matchIds.slice(0, RECENT_MATCHES_TO_SCAN)) {
      try {
        const match = await context.riot.getMatch(matchId);
        const performance = extractMatchPerformance(match, user.puuid);
        if (performance) scanned.push({ match, performance });
      } catch (error) {
        logger.warn('[roast] /comentario no pudo leer una partida', { matchId, error });
      }
    }
    if (scanned.length === 0) {
      await interaction.editReply({
        content: '⚠️ No pude leer el detalle de sus partidas recientes en la Riot API.',
      });
      return;
    }

    const latest = scanned[0]!;
    const linkedPuuids = new Set(linkedUsers.map((linked) => linked.puuid));
    const history: MatchReportRow[] = scanned.map(({ performance }) => ({
      matchId: performance.matchId,
      puuid: user.puuid,
      discordId: user.discordId,
      queueId: performance.queueId,
      championId: performance.championId,
      win: performance.win,
      playedAt: performance.gameCreation,
      status: 'sent',
      payloadJson: null,
      createdAt: new Date().toISOString(),
      sentAt: null,
      attempts: 0,
      lastError: null,
    }));

    const catalog = await context.ddragon.getChampionCatalog();
    const champion = catalog.byKey.get(latest.performance.championId) ?? null;
    const championName = champion?.name ?? `Campeón #${latest.performance.championId}`;

    // 3) Detección de la situación real (MISMOS triggers del sistema
    //    automático). SIN cooldown de 1 h ni dedup por match_id: modo manual.
    const trigger: RoastContext =
      detectRoastTrigger({
        discordId: user.discordId,
        puuid: user.puuid,
        performance: latest.performance,
        match: latest.match,
        linkedPuuids,
        history,
        championName,
      }) ?? buildGeneralRoastContext(user.discordId, latest.performance, championName);

    // 4) Texto + imagePrompt con el mismo generador estructurado
    //    (GEMINI_TEXT_MODEL, UNA llamada `{ roast, imagePrompt }`, con fallback
    //    local para el texto si Gemini no está disponible o falla).
    const geminiContent = await generateRoastContent(context.config, {
      discordId: user.discordId,
      championName,
      triggerType: trigger.triggerType,
      facts: trigger.promptFacts,
    });
    const text = geminiContent?.roast ?? buildFallbackRoastText(trigger, latest.performance);

    // Identidad + estadísticas clave para la tarjeta del foro (título
    // `<emoji> <RiotId> · <KDA o Racha> <Campeón>` y fields en línea) con los
    // datos reales de la última partida analizada.
    const forumStats: ForumCardStats = {
      displayName: `${user.gameName}#${user.tagLine}`,
      championName,
      kda: `${latest.performance.kills}/${latest.performance.deaths}/${latest.performance.assists}`,
      queueLp: queueLabel(latest.performance.queueId),
      streak: triggerStreakText(trigger),
    };

    // 5) Imagen con el mismo pipeline (caché → Cloudflare Workers AI con el
    //    `imagePrompt` de Gemini → Cloudinary → Data Dragon) y publicación en
    //    la galería del foro (destino principal) con el título identificable
    //    del invocador; `sendRoastMessage` NO registra en `ai_roast_logs`
    //    (pruebas seguidas).
    const sent = await sendRoastMessage(
      context,
      trigger,
      text,
      geminiContent?.imagePrompt ?? null,
      { forumManual: true, stats: forumStats },
    );
    if (!sent) {
      await interaction.editReply({
        content:
          '❌ No pude publicar el comentario ni en el canal de reportes ni en la galería del foro. Revisa los logs `[roast]`/`[forum]` en Render.',
      });
      return;
    }

    // 6) Diagnóstico efímero para quien ejecutó el comando: el foro de
    //    galería es el destino principal; #reportes-lolsito solo aparece
    //    como destino único (sin foro) o fallback de emergencia.
    const guildId = interaction.guildId ?? context.config.discordGuildId;
    const forumConfigured = context.config.forumGalleryChannelId !== null;
    const primaryLine = sent.forum
      ? `🖼️ Tarjeta publicada en la galería del foro (destino principal) · [ver post](${sent.forum.threadUrl})${
          sent.forum.tagName ? ` · etiqueta \`${sent.forum.tagName}\`` : ''
        }`
      : sent.message
        ? `Comentario publicado en <#${REPORTES_LOLSITO_CHANNEL_ID}>${
            forumConfigured ? ' (fallback de emergencia: foro no disponible)' : ''
          } · [ver mensaje](https://discord.com/channels/${guildId}/${REPORTES_LOLSITO_CHANNEL_ID}/${sent.message.id})`
        : '⚠️ No se pudo publicar en ningún destino (revisa los logs `[roast]`/`[forum]` en Render).';
    const diagnostic = new EmbedBuilder()
      .setColor(COLORS.info)
      .setTitle('🧪 /comentario — diagnóstico')
      .setDescription(primaryLine)
      .addFields(
        {
          name: '👤 Jugador elegido',
          value: `**${user.gameName}#${user.tagLine}**${target ? ` (opción \`usuario\`)` : ' (aleatorio de los vinculados)'}`,
          inline: false,
        },
        { name: '🏆 Campeón', value: championName, inline: true },
        {
          name: '📊 Situación detectada',
          value: TRIGGER_LABELS[trigger.triggerType],
          inline: false,
        },
        {
          name: '🖼️ Fuente de la imagen',
          value: IMAGE_SOURCE_LABELS[sent.source],
          inline: false,
        },
        {
          name: '✍️ Texto generado por',
          value: geminiContent?.roast
            ? `Gemini \`${context.config.geminiTextModel}\``
            : 'Fallback local (Gemini no disponible)',
          inline: false,
        },
      )
      .setFooter({
        text: 'Modo manual: sin cooldown de 1 h ni dedup por match_id (no se registra en ai_roast_logs).',
      })
      .setTimestamp();

    await interaction.editReply({ embeds: [diagnostic] });
    logger.info('[roast] /comentario ejecutado', {
      discordId: user.discordId,
      triggerType: trigger.triggerType,
      imageSource: sent.source,
      usedGemini: geminiContent !== null && geminiContent.roast !== null,
    });
  } catch (error) {
    logger.error('[roast] falló /comentario', { error });
    await interaction
      .editReply({
        content: `❌ Error al generar el comentario: ${
          error instanceof Error ? error.message : String(error)
        }`,
      })
      .catch(() => undefined);
  }
}

export const command: SlashCommand = { data, execute };
