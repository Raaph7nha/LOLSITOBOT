import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type Client,
  type SendableChannels,
} from 'discord.js';
import { RANKED_QUEUES } from '../config/constants.js';
import {
  buildGroupMatchReportEmbed,
  buildMatchReportEmbed,
  buildStreakEmbed,
} from '../embeds/matchReportEmbed.js';
import { buildRankChangeEmbed } from '../embeds/rankChangeEmbed.js';
import { maybeRoastPendingMatch } from '../services/roastService.js';
import { getDiscordErrorCode } from '../services/discordEventService.js';
import { syncUserRolesAsync } from '../services/roleSyncService.js';
import type { LinkedUser, MatchReportPayload } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import {
  buildMatchReportPayload,
  extractMatchPerformance,
  isReportablePerformance,
} from '../utils/matchStats.js';
import { classifyRankChange } from '../utils/rank.js';
import { computeStreak } from '../utils/streak.js';

export interface MatchWorkerOptions {
  client: Client;
  context: BotContext;
  channelId: string;
  intervalMs: number;
  historyCount: number;
}

interface PendingReport {
  cuenta: CuentaVigilada;
  payload: MatchReportPayload;
  inserted: boolean;
}

/**
 * Cuenta de LoL que monitorea el poller: el slot Principal (`puuid`) o el
 * Secundario (`lol_secondary_puuid`) de un miembro. Los reportes se
 * deduplican por `(match_id, puuid)` en `match_reports`, así que ambas
 * cuentas publican sus propios reportes sin duplicarse entre sí.
 */
export interface CuentaVigilada {
  discordId: string;
  puuid: string;
  gameName: string;
  tagLine: string;
  /** true = cuenta LoL Secundaria (el embed lo aclara en el reporte). */
  esSecundaria: boolean;
}

/**
 * Worker de polling (Match-V5): agrupa las partidas terminadas por `matchId`,
 * envía un embed individual (1 vinculado) o grupal (2+) con menciones al canal de
 * reportes, manda rachas/tilt y cambios de rango al canal de rangos, y detecta
 * ascensos/descensos/caídas de LP con sarcasmo.
 *
 * Monitorea TAMBBIÉN la cuenta LoL Secundaria (`lol_secondary_puuid`) de cada
 * miembro cuando existe: los reportes de ambas cuentas se deduplican por
 * `(match_id, puuid)` y el embed aclara cuando la partida corresponde a la
 * cuenta secundaria. Los cambios de rango y los roles automáticos siguen
 * usando SOLO la cuenta Principal (fuente única de roles).
 */
export class MatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  /** Evita repetir la oferta de configuración del canal de reportes por proceso. */
  private setupOfferSent = false;
  /**
   * Canales cuyo 10003 (Unknown Channel) ya se logueó una vez por proceso:
   * el worker corre cada pocos minutos y un canal obsoleto/eliminado NO debe
   * inundar los logs de Render con un ERROR/WARN idéntico en cada ciclo.
   */
  private readonly canalesDesconocidosLogueados = new Set<string>();

  constructor(private readonly options: MatchWorkerOptions) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    this.timer.unref?.();
    logger.info('Worker de partidas iniciado', { intervalMs: this.options.intervalMs });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const usuarios = await this.options.context.database.listLinkedUsers();
      const secundarias = await this.options.context.database.listLolSecondaryAccounts();

      // Todas las cuentas vigiladas: Principal + Secundaria (si existe). El
      // mapa por PUID resuelve cada participante de una partida a SU cuenta;
      // la deduplicación de reportes es `(match_id, puuid)`.
      const cuentas: CuentaVigilada[] = [
        ...usuarios.map((u) => ({
          discordId: u.discordId,
          puuid: u.puuid,
          gameName: u.gameName,
          tagLine: u.tagLine,
          esSecundaria: false,
        })),
        ...secundarias.map((s) => ({ ...s, esSecundaria: true })),
      ];
      const linkedByPuuid = new Map(cuentas.map((c) => [c.puuid, c]));

      // Fase 0: auto-sincronización de Riot IDs de LoL por PUUID (Account-V1
      // `by-puuid`): si el usuario cambió su `Nombre#TAG` en Riot, se actualiza
      // `game_name`/`tag_line` en la BD (SOLO campos de LoL) antes de procesar
      // partidas, de modo que reportes, roles y menciones reflejen la
      // identidad vigente. Incluye la cuenta secundaria (`lol_secondary_*`).
      // Nunca rompe el ciclo.
      await this.syncRiotIdentities(usuarios, secundarias);

      // Fase 1: recopila matchIds candidatos (aún no reportados) y completa líneas base.
      const candidateMatchIds = new Set<string>();
      for (const cuenta of cuentas) {
        try {
          const matchIds = await this.options.context.riot.getRankedMatchIds(
            cuenta.puuid,
            this.options.historyCount,
            { fresh: true },
          );
          for (const matchId of matchIds) {
            const existing = await this.options.context.database.getMatchReport(
              matchId,
              cuenta.puuid,
            );
            if (existing?.status === 'sent' || existing?.status === 'ignored') continue;
            if (existing?.status === 'baseline') {
              if (!existing.payloadJson) await this.backfillBaseline(cuenta, matchId);
              continue;
            }
            candidateMatchIds.add(matchId);
          }
        } catch (error) {
          logger.error('Falló la revisión del historial de un usuario', {
            discordId: cuenta.discordId,
            cuentaSecundaria: cuenta.esSecundaria,
            error,
          });
        }
      }

      // Fase 2: procesa cada partida candidata (agrupa los vinculados por matchId).
      for (const matchId of candidateMatchIds) {
        try {
          await this.processCandidateMatch(matchId, linkedByPuuid, usuarios);
        } catch (error) {
          logger.error('Falló el procesamiento de una partida', { matchId, error });
        }
      }

      // Fase 3: cambios de rango (canal de rangos + mención). INCLUYE las
      // cuentas secundarias: su `rank_state` se refresca en cada ciclo (una
      // llamada League-V4 fresh por cuenta, dentro del rate limit de Riot que
      // ya aplica al cliente) y sus ascensos/descensos se anuncian igual que
      // los de la principal — así el ranking web también las ve actualizadas.
      // Los roles automáticos de rango/main solo se resincronizan cuando
      // cambia la cuenta PRINCIPAL (los roles pertenecen al vínculo LoL del
      // miembro, que se resuelve siempre desde la cuenta principal).
      for (const cuenta of cuentas) {
        try {
          await this.checkRankChanges(cuenta, cuenta.esSecundaria === true);
        } catch (error) {
          logger.error('Falló la revisión de rango de un usuario', {
            discordId: cuenta.discordId,
            cuentaSecundaria: cuenta.esSecundaria,
            error,
          });
        }
      }

      await this.options.context.database.deleteExpiredCache();
    } finally {
      this.running = false;
    }
  }

  /** Completa los datos de una partida de línea base sin generar notificación. */
  private async backfillBaseline(cuenta: CuentaVigilada, matchId: string): Promise<void> {
    const { context } = this.options;
    const match = await context.riot.getMatch(matchId);
    const performance = extractMatchPerformance(match, cuenta.puuid);
    if (!performance) return;
    await context.database.updateMatchReportStats(matchId, cuenta.puuid, {
      queueId: performance.queueId,
      championId: performance.championId,
      win: performance.win,
      playedAt: performance.gameCreation,
      payloadJson: null,
    });
  }

  /**
   * Auto-sincronización de Riot IDs de LoL por PUUID: Account-V1
   * (`riot/account/v1/accounts/by-puuid`) devuelve la identidad VIGENTE de una
   * cuenta — el PUUID no cambia aunque el usuario cambie su `Nombre#TAG`. Si
   * difiere de `game_name`/`tag_line` en la BD, se persiste con
   * `syncLoLIdentity` (SOLO campos de LoL: los datos de VALORANT
   * `valorant_riot_id`/`valorant_puuid`/`valorant_enabled`, el historial de
   * partidas y los rangos quedan intactos).
   *
   * La consulta usa `fresh: true` (la caché de cuenta es de 24 h) para detectar
   * el cambio de nick sin demora. Un fallo por usuario (API caída, 404…) se
   * loguea en DEBUG y el ciclo continúa con el siguiente: nunca rompe el
   * worker ni los reportes.
   */
  private async syncRiotIdentities(
    usuarios: LinkedUser[],
    secundarias: { discordId: string; puuid: string; gameName: string; tagLine: string }[],
  ): Promise<void> {
    const { context } = this.options;
    for (const usuario of usuarios) {
      try {
        const account = await context.riot.getAccountByPuuid(usuario.puuid, { fresh: true });
        if (
          account.gameName === usuario.gameName &&
          account.tagLine === usuario.tagLine
        ) {
          continue;
        }
        const anterior = `${usuario.gameName}#${usuario.tagLine}`;
        await context.database.syncLoLIdentity(
          usuario.discordId,
          account.gameName,
          account.tagLine,
        );
        // Mantiene coherente el ciclo en curso (reportes/roles de esta pasada
        // usan la fila ya actualizada).
        usuario.gameName = account.gameName;
        usuario.tagLine = account.tagLine;
        logger.info('Riot ID de LoL sincronizado tras cambio de nick (Account-V1 por PUUID)', {
          discordId: usuario.discordId,
          anterior,
          nuevo: `${account.gameName}#${account.tagLine}`,
        });
      } catch (error) {
        logger.debug('No se pudo sincronizar el Riot ID de LoL por PUUID; se continúa el ciclo', {
          discordId: usuario.discordId,
          error,
        });
      }
    }

    // Auto-sincronización de la identidad de la cuenta SECUNDARIA (mismo
    // mecanismo Account-V1 por PUUID, pero persistiendo SOLO las columnas
    // `lol_secondary_*`: el slot principal y el de VALORANT no se tocan).
    for (const cuenta of secundarias) {
      try {
        const account = await context.riot.getAccountByPuuid(cuenta.puuid, { fresh: true });
        if (
          account.gameName === cuenta.gameName &&
          account.tagLine === cuenta.tagLine
        ) {
          continue;
        }
        const anterior = `${cuenta.gameName}#${cuenta.tagLine}`;
        await context.database.syncLolSecondaryIdentity(
          cuenta.discordId,
          account.gameName,
          account.tagLine,
        );
        cuenta.gameName = account.gameName;
        cuenta.tagLine = account.tagLine;
        logger.info(
          'Riot ID de LoL secundario sincronizado tras cambio de nick (Account-V1 por PUUID)',
          {
            discordId: cuenta.discordId,
            anterior,
            nuevo: `${account.gameName}#${account.tagLine}`,
          },
        );
      } catch (error) {
        logger.debug(
          'No se pudo sincronizar el Riot ID de LoL secundario por PUUID; se continúa el ciclo',
          { discordId: cuenta.discordId, error },
        );
      }
    }
  }

  private async processCandidateMatch(
    matchId: string,
    linkedByPuuid: Map<string, CuentaVigilada>,
    usuarios: LinkedUser[],
  ): Promise<void> {
    const { context } = this.options;
    const match = await context.riot.getMatch(matchId);
    const linkedParticipants = match.info.participants.filter((p) =>
      linkedByPuuid.has(p.puuid),
    );
    if (linkedParticipants.length === 0) return;

    const pending: PendingReport[] = [];
    for (const participant of linkedParticipants) {
      const cuenta = linkedByPuuid.get(participant.puuid);
      if (!cuenta) continue;
      const existing = await context.database.getMatchReport(matchId, participant.puuid);
      // Ya reportado/ignorado/línea base → no se vuelve a notificar.
      if (existing && existing.status !== 'pending') continue;

      const performance = extractMatchPerformance(match, participant.puuid);
      if (!performance) continue;
      if (!isReportablePerformance(performance)) {
        if (!existing) {
          await context.database.markMatchReportIgnored(
            matchId,
            participant.puuid,
            cuenta.discordId,
          );
        }
        continue;
      }

      // La cuenta secundaria viaja marcada en el payload para que el embed
      // aclare de qué cuenta es la partida (retrocompatible: ausente =
      // cuenta Principal).
      const payload: MatchReportPayload = {
        ...buildMatchReportPayload(cuenta, performance, null),
        cuentaSecundaria: cuenta.esSecundaria,
      };
      pending.push({ cuenta, payload, inserted: !existing });
    }
    if (pending.length === 0) return;

    // Registra el matchId para todos los integrantes involucrados (nunca duplicados).
    for (const item of pending) {
      if (!item.inserted) continue;
      await context.database.insertMatchReport({
        matchId,
        puuid: item.cuenta.puuid,
        discordId: item.cuenta.discordId,
        queueId: item.payload.queueId,
        championId: item.payload.championId,
        win: item.payload.win,
        playedAt: item.payload.gameCreation,
        status: 'pending',
        payloadJson: JSON.stringify(item.payload),
      });
    }

    const channel = await this.getMatchChannel();
    if (!channel) return; // deja pending para reintentar en el próximo ciclo

    let announced = false;
    try {
      await this.sendMatchAnnouncement(channel, pending);
      for (const item of pending) {
        await context.database.markMatchReportSent(matchId, item.cuenta.puuid);
      }
      announced = true;
    } catch (error) {
      logger.error('No se pudo enviar el anuncio de partida', { matchId, error });
      for (const item of pending) {
        await context.database.markMatchReportFailed(
          matchId,
          item.cuenta.puuid,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (!announced) return;

    // Comentarios sarcásticos en el canal de reportes (cooldown estricto de 1 h por
    // persona + dedup por match_id; solo tras un anuncio exitoso). Nunca
    // bloquea el ciclo: cada evaluación captura sus propios errores. Solo se
    // evalúan reportes de la cuenta Principal (la Secundaria no genera sus
    // propios comentarios/roles).
    const linkedPuuids = new Set(linkedByPuuid.keys());
    const usuariosPorPuuid = new Map(usuarios.map((u) => [u.puuid, u]));
    for (const item of pending) {
      if (item.cuenta.esSecundaria) continue;
      const usuario = usuariosPorPuuid.get(item.cuenta.puuid);
      if (!usuario) continue;
      await maybeRoastPendingMatch(context, { user: usuario, payload: item.payload }, match, linkedPuuids).catch(
        (error: unknown) =>
          logger.warn('[roast] falló la evaluación de un comentario', {
            matchId,
            discordId: item.cuenta.discordId,
            error,
          }),
      );
    }
  }

  private async sendMatchAnnouncement(
    channel: SendableChannels,
    pending: PendingReport[],
  ): Promise<void> {
    const { context } = this.options;

    if (pending.length === 1) {
      const item = pending[0]!;
      const reportEmbed = await buildMatchReportEmbed(item.payload, context.ddragon);
      await channel.send({
        content: `<@${item.cuenta.discordId}>`,
        embeds: [reportEmbed],
        allowedMentions: { users: [item.cuenta.discordId] },
      });
    } else {
      const payloads = pending.map((item) => item.payload);
      const groupEmbed = await buildGroupMatchReportEmbed(payloads, context.ddragon);
      const mentionIds = pending.map((item) => item.cuenta.discordId);
      await channel.send({
        content: mentionIds.map((id) => `<@${id}>`).join(' '),
        embeds: [groupEmbed],
        allowedMentions: { users: mentionIds },
      });
    }

    // Rachas / tilt → canal de rangos (con mención a la persona involucrada).
    for (const item of pending) {
      await this.sendStreakAlert(item.cuenta, item.payload);
    }
  }

  private async sendStreakAlert(cuenta: CuentaVigilada, payload: MatchReportPayload): Promise<void> {
    const { context } = this.options;
    const history = await context.database.listMatchHistory(cuenta.puuid, 20);
    const streak = computeStreak(history);
    if (!streak || streak.count < 3) return;

    const streakEmbed = buildStreakEmbed(payload, streak);
    if (!streakEmbed) return;
    const channel = await this.getRankChannel();
    if (!channel) return;
    await channel.send({
      content: `<@${cuenta.discordId}>`,
      embeds: [streakEmbed],
      allowedMentions: { users: [cuenta.discordId] },
    });
  }

  /**
   * Compara el rango actual con el guardado y anuncia con sarcasmo al canal
   * de rangos. Acepta la cuenta Principal o Secundaria (misma forma mínima):
   * el `rank_state` se refresca SIEMPRE (fuente del ranking web y de los
   * roles), pero la resincronización de roles automáticos solo se dispara en
   * cambios de la cuenta principal (`esSecundaria = false`).
   */
  private async checkRankChanges(
    user: Pick<LinkedUser, 'discordId' | 'puuid' | 'gameName' | 'tagLine'>,
    esSecundaria = false,
  ): Promise<void> {
    const { context } = this.options;
    const ranks = await context.riot.getRankSet(user.puuid, { fresh: true });
    let rankChanged = false;

    for (const queue of RANKED_QUEUES) {
      const current = ranks[queue.key];
      const previous = await context.database.getRankState(user.puuid, current.queueType);
      try {
        await context.database.saveRankState(current);
      } catch (error) {
        // Contexto claro si el guardado falla (p. ej. vínculo inexistente o
        // restricción de BD): qué cuenta es (principal/secundaria), qué PUID y
        // qué queue falló. El resto del ciclo (y la otra queue) continúa.
        logger.warn('No se pudo guardar el rank_state de la cuenta', {
          discordId: user.discordId,
          puuid: user.puuid,
          cuentaSecundaria: esSecundaria,
          queue: queue.key,
          error,
        });
        continue;
      }
      if (!previous) {
        // Primer guardado de este queue: los roles aún pueden estar desactualizados.
        rankChanged = true;
        continue;
      }

      const change = classifyRankChange(previous, current);
      if (!change) continue;
      rankChanged = true;

      const channel = await this.getRankChannel();
      if (!channel) return;

      const embed = buildRankChangeEmbed({
        user,
        queueLabel: queue.label,
        before: previous,
        after: current,
        change,
      });
      await channel.send({
        content: `<@${user.discordId}>`,
        embeds: [embed],
        allowedMentions: { users: [user.discordId] },
      });
      logger.info('Cambio de rango detectado', {
        discordId: user.discordId,
        queue: queue.key,
        kind: change.kind,
      });
    }

    // El rango guardado cambió (o se completó por primera vez): sincroniza los
    // roles automáticos de rango/main sin bloquear el ciclo del worker. Solo
    // para la cuenta principal: los roles del miembro se resuelven siempre
    // desde el vínculo LoL principal (`getLinkedUserByDiscordId`), así que un
    // cambio en la secundaria no tiene efecto sobre ellos.
    if (rankChanged && !esSecundaria) {
      syncUserRolesAsync(context, user.discordId, 'cambio de rango en el worker');
    }
  }

  private async getMatchChannel(): Promise<SendableChannels | null> {
    // `bot_channels` manda; si `match_reports` aún no está configurado, se usa
    // el canal actual y se ofrece al admin el botón de configuración (una vez).
    const configured = await this.options.context.database
      .getBotChannel('match_reports')
      .catch(() => null);
    const channelId =
      configured?.channelId ?? this.options.context.config.matchReportsChannelId;
    const channel = await this.getSendableChannel(channelId);
    if (channel && !configured) {
      await this.offerMatchChannelSetup(channel);
    }
    return channel;
  }

  private async getRankChannel(): Promise<SendableChannels | null> {
    const configured = await this.options.context.database
      .getBotChannel('rank_alerts')
      .catch(() => null);
    return this.getSendableChannel(
      configured?.channelId ?? this.options.context.config.rankAlertsChannelId,
    );
  }

  /** Ofrece (una vez por proceso) los botones de configuración al admin. */
  private async offerMatchChannelSetup(channel: SendableChannels): Promise<void> {
    if (this.setupOfferSent) return;
    this.setupOfferSent = true;
    try {
      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(0x3498db)
            .setTitle('⚙️ Canal de reportes no configurado')
            .setDescription(
              'Los reportes post-partida se publican aquí porque `match_reports` no está ' +
                'configurado en `bot_channels`. Un admin puede configurarlo con los botones.',
            )
            .setTimestamp(new Date()),
        ],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId('chan:pick:match_reports')
              .setLabel('Usar canal existente')
              .setEmoji('📌')
              .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
              .setCustomId('chan:new:match_reports')
              .setLabel('Crear canal nuevo con permisos')
              .setEmoji('✨')
              .setStyle(ButtonStyle.Success),
          ),
        ],
      });
    } catch (error) {
      logger.warn('No se pudo ofrecer la configuración del canal de reportes', { error });
    }
  }

  private async getSendableChannel(channelId: string): Promise<SendableChannels | null> {
    try {
      const channel = await this.options.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) {
        logger.error('El canal configurado no existe o no admite mensajes', { channelId });
        return null;
      }
      return channel;
    } catch (error) {
      // 10003 (Unknown Channel): el canal ya no existe (p. ej. el obsoleto
      // `1557880079407906909` en instalaciones antiguas). Se tolera de forma
      // segura: un único WARN por canal y proceso; el resto de ciclos cae a
      // DEBUG para no inundar los logs. El ciclo continúa con la siguiente
      // cuenta (nunca rompe el worker).
      if (getDiscordErrorCode(error) === 10003) {
        if (!this.canalesDesconocidosLogueados.has(channelId)) {
          this.canalesDesconocidosLogueados.add(channelId);
          logger.warn('El canal configurado ya no existe (10003 Unknown Channel; tolerado)', {
            channelId,
          });
        } else {
          logger.debug('Canal inexistente omitido de nuevo (10003 ya logueado una vez)', {
            channelId,
          });
        }
        return null;
      }
      logger.error('No se pudo acceder al canal', { channelId, error });
      return null;
    }
  }
}
