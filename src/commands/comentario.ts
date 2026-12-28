import {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS, REPORTES_LOLSITO_CHANNEL_ID } from '../config/constants.js';
import { buildFallbackImagePrompt, generateRoastContent } from '../services/geminiService.js';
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
  cloudflare: 'cloudflare (Workers AI `flux-2-dev` → fallback `phoenix-1.0` → subida a Cloudinary)',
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
    const objetivo = interaction.options.getUser('usuario');
    const usuariosVinculados = await context.database.listLinkedUsers();

    if (!objetivo && usuariosVinculados.length === 0) {
      await interaction.editReply({
        content:
          '⚠️ No hay cuentas de Riot vinculadas en la base de datos. Alguien debe usar `/vincular Nombre#TAG` primero.',
      });
      return;
    }

    const usuario = objetivo
      ? await context.database.getLinkedUserByDiscordId(objetivo.id)
      : pickRandom(usuariosVinculados);

    if (!usuario) {
      await interaction.editReply({
        content: `⚠️ <@${objetivo?.id}> no tiene ninguna cuenta de Riot vinculada. Que use \`/vincular Nombre#TAG\` y vuelve a intentarlo.`,
      });
      return;
    }

    // 2) Últimas 5 partidas reales (Match-V5): clasificatorias y, si no hay,
    //    cualquier cola reciente.
    let idsPartidas = await context.riot.getRankedMatchIds(usuario.puuid, RECENT_MATCHES_TO_SCAN, {
      fresh: true,
    });
    if (idsPartidas.length === 0) {
      idsPartidas = await context.riot.getRecentMatchIds(usuario.puuid, RECENT_MATCHES_TO_SCAN, {
        fresh: true,
      });
    }
    if (idsPartidas.length === 0) {
      await interaction.editReply({
        content: `⚠️ **${usuario.gameName}#${usuario.tagLine}** no tiene partidas recientes en la Riot API.`,
      });
      return;
    }

    const partidasAnalizadas: Array<{ match: MatchDetails; performance: MatchPerformance }> = [];
    for (const idPartida of idsPartidas.slice(0, RECENT_MATCHES_TO_SCAN)) {
      try {
        const partida = await context.riot.getMatch(idPartida);
        const rendimiento = extractMatchPerformance(partida, usuario.puuid);
        if (rendimiento) partidasAnalizadas.push({ match: partida, performance: rendimiento });
      } catch (error) {
        logger.warn('[roast] /comentario no pudo leer una partida', { matchId: idPartida, error });
      }
    }
    if (partidasAnalizadas.length === 0) {
      await interaction.editReply({
        content: '⚠️ No pude leer el detalle de sus partidas recientes en la Riot API.',
      });
      return;
    }

    const ultimaPartida = partidasAnalizadas[0]!;
    const puuidsVinculados = new Set(usuariosVinculados.map((vinculado) => vinculado.puuid));
    const historial: MatchReportRow[] = partidasAnalizadas.map(({ performance: rendimiento }) => ({
      matchId: rendimiento.matchId,
      puuid: usuario.puuid,
      discordId: usuario.discordId,
      queueId: rendimiento.queueId,
      championId: rendimiento.championId,
      win: rendimiento.win,
      playedAt: rendimiento.gameCreation,
      status: 'sent',
      payloadJson: null,
      createdAt: new Date().toISOString(),
      sentAt: null,
      attempts: 0,
      lastError: null,
    }));

    const catalogo = await context.ddragon.getChampionCatalog();
    const campeon = catalogo.byKey.get(ultimaPartida.performance.championId) ?? null;
    const nombreCampeon = campeon?.name ?? `Campeón #${ultimaPartida.performance.championId}`;

    // 3) Detección de la situación real (MISMOS triggers del sistema
    //    automático). SIN cooldown de 1 h ni dedup por match_id: modo manual.
    const trigger: RoastContext =
      detectRoastTrigger({
        discordId: usuario.discordId,
        puuid: usuario.puuid,
        performance: ultimaPartida.performance,
        match: ultimaPartida.match,
        linkedPuuids: puuidsVinculados,
        history: historial,
        championName: nombreCampeon,
      }) ?? buildGeneralRoastContext(usuario.discordId, ultimaPartida.performance, nombreCampeon);

    // 4) Texto + imagePrompt con el mismo generador estructurado
    //    (GEMINI_TEXT_MODEL, UNA llamada `{ roast, imagePrompt }` dirigida con
    //    la descripción OFICIAL del campeón de Data Dragon, con fallback local
    //    para el texto y respaldo determinístico enriquecido para el imagePrompt
    //    si Gemini no está disponible o falla).
    const descripcionOficial = await context.ddragon
      .getChampionOfficialDescription(ultimaPartida.performance.championId)
      .catch(() => null);
    const contenidoGemini = await generateRoastContent(context.config, {
      discordId: usuario.discordId,
      championName: nombreCampeon,
      triggerType: trigger.triggerType,
      facts: trigger.promptFacts,
      officialDescription: descripcionOficial,
    });
    const texto = contenidoGemini?.roast ?? buildFallbackRoastText(trigger, ultimaPartida.performance);
    // Si Gemini no respondió en absoluto, el imagePrompt determinístico
    // enriquecido (con descripción oficial) viaja al renderizador de
    // Cloudflare Workers AI en lugar del prompt local genérico.
    const imagePrompt =
      contenidoGemini?.imagePrompt ?? buildFallbackImagePrompt(nombreCampeon, descripcionOficial);

    // Identidad + estadísticas clave para la tarjeta del foro (título
    // `<emoji> <RiotId> · <KDA o Racha> <Campeón>` y fields en línea) con los
    // datos reales de la última partida analizada.
    const estadisticasForo: ForumCardStats = {
      displayName: `${usuario.gameName}#${usuario.tagLine}`,
      championName: nombreCampeon,
      kda: `${ultimaPartida.performance.kills}/${ultimaPartida.performance.deaths}/${ultimaPartida.performance.assists}`,
      queueLp: queueLabel(ultimaPartida.performance.queueId),
      streak: triggerStreakText(trigger),
    };

    // 5) Imagen con el mismo pipeline (caché → Cloudflare Workers AI con el
    //    `imagePrompt` de Gemini o su respaldo enriquecido → Cloudinary → Data
    //    Dragon) y publicación en la galería del foro (destino principal) con
    //    el título identificable del invocador; `sendRoastMessage` NO registra
    //    en `ai_roast_logs` (pruebas seguidas).
    const enviado = await sendRoastMessage(
      context,
      trigger,
      texto,
      imagePrompt,
      { forumManual: true, stats: estadisticasForo },
    );
    if (!enviado) {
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
    const foroConfigurado = context.config.forumGalleryChannelId !== null;
    const lineaPrincipal = enviado.forum
      ? `🖼️ Tarjeta publicada en la galería del foro (destino principal) · [ver post](${enviado.forum.threadUrl})${
          enviado.forum.tagName ? ` · etiqueta \`${enviado.forum.tagName}\`` : ''
        }`
      : enviado.message
        ? `Comentario publicado en <#${REPORTES_LOLSITO_CHANNEL_ID}>${
            foroConfigurado ? ' (fallback de emergencia: foro no disponible)' : ''
          } · [ver mensaje](https://discord.com/channels/${guildId}/${REPORTES_LOLSITO_CHANNEL_ID}/${enviado.message.id})`
        : '⚠️ No se pudo publicar en ningún destino (revisa los logs `[roast]`/`[forum]` en Render).';
    const diagnostico = new EmbedBuilder()
      .setColor(COLORS.info)
      .setTitle('🧪 /comentario — diagnóstico')
      .setDescription(lineaPrincipal)
      .addFields(
        {
          name: '👤 Jugador elegido',
          value: `**${usuario.gameName}#${usuario.tagLine}**${objetivo ? ` (opción \`usuario\`)` : ' (aleatorio de los vinculados)'}`,
          inline: false,
        },
        { name: '🏆 Campeón', value: nombreCampeon, inline: true },
        {
          name: '📊 Situación detectada',
          value: TRIGGER_LABELS[trigger.triggerType],
          inline: false,
        },
        {
          name: '🖼️ Fuente de la imagen',
          value: IMAGE_SOURCE_LABELS[enviado.source],
          inline: false,
        },
        {
          name: '✍️ Texto generado por',
          value: contenidoGemini?.roast
            ? `Gemini \`${context.config.geminiTextModel}\``
            : 'Fallback local (Gemini no disponible)',
          inline: false,
        },
      )
      .setFooter({
        text: 'Modo manual: sin cooldown de 1 h ni dedup por match_id (no se registra en ai_roast_logs).',
      })
      .setTimestamp();

    await interaction.editReply({ embeds: [diagnostico] });
    logger.info('[roast] /comentario ejecutado', {
      discordId: usuario.discordId,
      triggerType: trigger.triggerType,
      imageSource: enviado.source,
      usedGemini: contenidoGemini !== null && contenidoGemini.roast !== null,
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
