import type { Client, SendableChannels } from 'discord.js';
import { LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID } from '../config/constants.js';
import { buildLolNewsEmbed, buildLolNewsEmbedPrueba } from '../embeds/lolNewsEmbed.js';
import type { BotDatabase } from '../db/database.js';
import type { LolNewsArticle } from '../types/app.js';
import type { BotContext } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { obtenerNoticiasLoL } from '../services/lolNewsService.js';

/** Ciclo de revisión de noticias: cada 15 minutos. */
export const LOL_NEWS_INTERVAL_MS = 15 * 60_000;

/** Jitter máximo inicial: el primer ciclo ocurre entre 0 y 90 s tras arrancar. */
export const LOL_NEWS_JITTER_MS = 90_000;

/**
 * Tope de publicaciones por ciclo: si el bot estuvo caído y hay una cola de
 * noticias nuevas, se publican como máximo 3 por ciclo (las más VIEJAS
 * primero, para mantener el orden cronológico) y el resto sale en ciclos
 * siguientes. Nunca inunda el canal de golpe.
 */
export const LOL_NEWS_MAX_PUBLICACIONES_POR_CICLO = 3;

export interface LolNewsWorkerOptions {
  client: Client;
  context: BotContext;
  /** Periodo entre revisiones (default `LOL_NEWS_INTERVAL_MS`). */
  intervalMs?: number;
  /** Jitter máximo del primer ciclo (default `LOL_NEWS_JITTER_MS`). */
  jitterMs?: number;
}

/**
 * Worker de anuncios automáticos de noticias de League of Legends.
 *
 * Cada ciclo (15 min):
 * 1. Respeta el toggle del panel (`lol_news_state.enabled`).
 * 2. Scrapea los feeds es-mx (con fallback es-es) vía `obtenerNoticiasLoL`.
 * 3. Deduplica contra `lol_news_announcements` por URL canónica y GUID.
 * 4. Publica los nuevos en el canal `lol_news` de `bot_channels`
 *    (default `1557863305224388648`) con `allowedMentions: { parse: [] }`.
 *
 * Política de PRIMER ARRANQUE (tabla vacía): siembra TODO el historial
 * actual como `sembrado` (sin publicar) y publica ÚNICAMENTE el artículo más
 * reciente. Así el canal no se inunda con 100+ artículos antiguos al
 * desplegar por primera vez, pero el anuncio de arranque muestra lo último.
 *
 * Robustez: cada fase captura sus errores — un fallo del scraper, de la BD o
 * de Discord deja registro y el ciclo siguiente reintenta; NUNCA tumba al bot.
 */
export class LolNewsWorker {
  private timer: NodeJS.Timeout | null = null;
  private arranqueTimer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(private readonly options: LolNewsWorkerOptions) {}

  /**
   * Arranca el worker: el primer ciclo se dispara tras un jitter aleatorio
   * (0–`jitterMs`) para no saturar el arranque de Render, y luego cada
   * `intervalMs`. Los timers van con `unref` para no bloquear el apagado.
   */
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const jitterMs = this.options.jitterMs ?? LOL_NEWS_JITTER_MS;
    const jitter = Math.floor(Math.random() * jitterMs);
    this.arranqueTimer = setTimeout(() => {
      void this.tick();
    }, jitter);
    this.arranqueTimer.unref?.();
    const intervalMs = this.options.intervalMs ?? LOL_NEWS_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();
    logger.info('Worker de noticias de LoL iniciado', {
      intervalMs,
      jitterMs: jitter,
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.arranqueTimer) {
      clearTimeout(this.arranqueTimer);
      this.arranqueTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Un ciclo completo de revisión/publicación. Idempotente y seguro:
   * `running` evita solaparse y todo va dentro de try/catch.
   * Lo invoca el intervalo y también el botón «Forzar revisión» del panel.
   */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    const inicio = Date.now();
    try {
      const estado = await this.options.context.database.obtenerEstadoLolNews();
      if (!estado.enabled) return;

      const resultado = await obtenerNoticiasLoL();
      if (resultado.articulos.length === 0) {
        logger.warn('Revisión de noticias de LoL sin artículos', {
          localeUsado: resultado.localeUsado,
          errores: resultado.errores,
        });
        await this.guardarResultado(estado.enabled, {
          ok: false,
          motivo: 'sin_articulos',
          localeUsado: resultado.localeUsado,
          errores: resultado.errores.slice(0, 5),
          duracionMs: Date.now() - inicio,
        });
        return;
      }

      const totalRegistrados =
        await this.options.context.database.contarLolNewsAnnouncements();
      const esPrimerArranque = totalRegistrados === 0;

      const nuevos = await this.filtrarNuevos(resultado.articulos);

      let publicados = 0;
      let sembrados = 0;
      let ultimoTitulo: string | null = null;

      if (esPrimerArranque) {
        // Política de primer arranque: publicar ÚNICAMENTE el artículo más
        // reciente (artículos ya ordenados desc) y sembrar el RESTO del
        // historial como `sembrado` (sin publicar). El más reciente se
        // publica PRIMERO para que `guardarLolNewsAnnouncement` (ON CONFLICT
        // DO NOTHING) lo registre directamente como `publicado` con su
        // message_id; luego se siembran los demás.
        const masReciente = resultado.articulos[0];
        const canal = await this.getCanalNoticias();
        if (
          masReciente !== undefined &&
          canal !== null &&
          (await this.publicar(canal, masReciente))
        ) {
          publicados = 1;
          ultimoTitulo = masReciente.title;
        }
        for (const articulo of resultado.articulos) {
          if (publicados > 0 && articulo === masReciente) continue;
          await this.registrar(articulo, 'sembrado');
          sembrados += 1;
        }
        logger.info('Primer arranque del worker de noticias: historial sembrado', {
          sembrados,
          publicados,
          localeUsado: resultado.localeUsado,
        });
      } else if (nuevos.length > 0) {
        // Ciclo normal: publica los nuevos en orden CRONOLÓGICO (los más
        // viejos primero, como se leen en Discord) con tope por ciclo; el
        // resto de la cola sale en los ciclos siguientes.
        const porPublicar = [...nuevos]
          .reverse()
          .slice(0, LOL_NEWS_MAX_PUBLICACIONES_POR_CICLO);
        const canal = await this.getCanalNoticias();
        for (const articulo of porPublicar) {
          if (!canal) break;
          if (await this.publicar(canal, articulo)) {
            publicados += 1;
            ultimoTitulo = articulo.title;
          }
        }
        logger.info('Nuevas noticias de LoL procesadas', {
          detectadas: nuevos.length,
          publicados,
          pendientes: nuevos.length - publicados,
        });
      }

      await this.guardarResultado(estado.enabled, {
        ok: true,
        primerArranque: esPrimerArranque,
        scrapeados: resultado.articulos.length,
        nuevos: nuevos.length,
        publicados,
        sembrados,
        localeUsado: resultado.localeUsado,
        errores: resultado.errores.slice(0, 5),
        ultimoTitulo,
        duracionMs: Date.now() - inicio,
      });
    } catch (error) {
      // Última barrera: ningún error del ciclo debe propagarse al intervalo.
      logger.error('Fallo el ciclo del worker de noticias de LoL', { error });
      try {
        const estado = await this.options.context.database.obtenerEstadoLolNews();
        await this.guardarResultado(estado.enabled, {
          ok: false,
          motivo: 'error',
          error: error instanceof Error ? error.message : String(error),
          duracionMs: Date.now() - inicio,
        });
      } catch (errorEstado) {
        logger.error('No se pudo guardar el estado de error del worker de noticias', {
          error: errorEstado,
        });
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Filtra los artículos que aún no están registrados, por URL canónica Y por
   * GUID (la misma noticia con slug distinto entre regiones no pasa dos veces).
   */
  private async filtrarNuevos(articulos: LolNewsArticle[]): Promise<LolNewsArticle[]> {
    const { database } = this.options.context;
    const nuevos: LolNewsArticle[] = [];
    for (const articulo of articulos) {
      try {
        if (await database.existeLolNewsAnnouncement(articulo.canonicalUrl)) continue;
        if (articulo.guid && (await database.existeLolNewsGuid(articulo.guid))) continue;
        nuevos.push(articulo);
      } catch (error) {
        logger.warn('No se pudo verificar la existencia de una noticia; se omite', {
          canonicalUrl: articulo.canonicalUrl,
          error,
        });
      }
    }
    return nuevos;
  }

  /**
   * Publica un artículo en el canal y lo registra como `publicado` SOLO si el
   * envío a Discord tuvo éxito (un fallo de envío se reintenta el ciclo
   * siguiente; nunca se marca publicado a ciegas).
   */
  private async publicar(
    canal: SendableChannels,
    articulo: LolNewsArticle,
  ): Promise<boolean> {
    try {
      const mensaje = await canal.send({
        embeds: [buildLolNewsEmbed(articulo)],
        // Política del panel de anuncios: sin pingues de ningún tipo.
        allowedMentions: { parse: [] },
      });
      await this.registrar(articulo, 'publicado', mensaje.channelId, mensaje.id);
      logger.info('Noticia de LoL publicada', {
        titulo: articulo.title,
        channelId: mensaje.channelId,
        messageId: mensaje.id,
      });
      return true;
    } catch (error) {
      logger.error('No se pudo publicar la noticia de LoL', {
        titulo: articulo.title,
        error,
      });
      return false;
    }
  }

  /** Registra un artículo en `lol_news_announcements` (idempotente). */
  private async registrar(
    articulo: LolNewsArticle,
    status: 'sembrado' | 'publicado',
    channelId: string | null = null,
    messageId: string | null = null,
  ): Promise<void> {
    await this.options.context.database.guardarLolNewsAnnouncement({
      canonicalUrl: articulo.canonicalUrl,
      guid: articulo.guid,
      source: articulo.source,
      category: articulo.category,
      title: articulo.title,
      summary: articulo.summary || null,
      imageUrl: articulo.imageUrl,
      publishedAt: articulo.publishedAt,
      status,
      channelId,
      messageId,
    });
  }

  /** Guarda el diagnóstico del ciclo en `lol_news_state` (fila única). */
  private async guardarResultado(
    enabled: boolean,
    lastResult: Record<string, unknown>,
  ): Promise<void> {
    await this.options.context.database.guardarEstadoLolNews({
      enabled,
      lastRunAt: new Date().toISOString(),
      lastResult,
    });
  }

  /**
   * Canal de anuncios: `bot_channels` (`lol_news`) manda; si no está
   * configurado se usa el canal fijo `1557863305224388648`. Nunca toca los
   * canales de reportes (`1583450880940965999`) ni el chat general
   * (`1557880018032402503`).
   */
  private async getCanalNoticias(): Promise<SendableChannels | null> {
    const configured = await this.options.context.database
      .getBotChannel('lol_news')
      .catch(() => null);
    const channelId = configured?.channelId ?? LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID;
    try {
      const channel = await this.options.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) {
        logger.error('El canal de noticias de LoL no existe o no admite mensajes', {
          channelId,
        });
        return null;
      }
      return channel;
    } catch (error) {
      logger.error('No se pudo acceder al canal de noticias de LoL', {
        channelId,
        error,
      });
      return null;
    }
  }
}

/**
 * Publicación de PRUEBA desde el panel `/admin`: scrapea, toma el artículo más
 * reciente y lo envía con embed de prueba (no se registra en la BD). Nunca
 * lanza: devuelve `{ ok: false, error }` ante cualquier fallo.
 */
export async function publicarNoticiaPruebaLolNews(opciones: {
  client: Client;
  database: BotDatabase;
  /** Canal destino (default: `bot_channels` → constante fija). */
  channelId?: string | null;
}): Promise<{ ok: boolean; titulo?: string; error?: string }> {
  try {
    const resultado = await obtenerNoticiasLoL();
    const articulo = resultado.articulos[0];
    if (!articulo) {
      return { ok: false, error: 'El scrapeo no devolvió artículos' };
    }
    const configured = await opciones.database
      .getBotChannel('lol_news')
      .catch(() => null);
    const channelId = opciones.channelId ?? configured?.channelId ?? LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID;
    const channel = await opciones.client.channels.fetch(channelId);
    if (!channel || !channel.isSendable()) {
      return { ok: false, error: `El canal ${channelId} no admite mensajes` };
    }
    const mensaje = await channel.send({
      embeds: [buildLolNewsEmbedPrueba(articulo)],
      allowedMentions: { parse: [] },
    });
    logger.info('Publicación de prueba de noticias de LoL enviada', {
      channelId: mensaje.channelId,
      messageId: mensaje.id,
      titulo: articulo.title,
    });
    return { ok: true, titulo: articulo.title };
  } catch (error) {
    logger.error('Fallo la publicación de prueba de noticias de LoL', { error });
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
