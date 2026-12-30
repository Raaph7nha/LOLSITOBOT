import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'discord.js';
import {
  CANAL_ALERTAS_REPORTES_ID,
  CHAT_LIGOLEYEN_CHANNEL_ID,
  LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID,
} from '../src/config/constants.js';
import {
  canonicalizarUrlNoticia,
  derivarCategoria,
  esImagenPortadaValida,
  extraerArticulosDeHtml,
  extraerGuidNormalizado,
  obtenerNoticiasLoL,
  resumenATextoPlano,
  urlsFuentesNoticias,
} from '../src/services/lolNewsService.js';
import { buildLolNewsEmbed, buildLolNewsEmbedPrueba } from '../src/embeds/lolNewsEmbed.js';
import {
  LOL_NEWS_MAX_PUBLICACIONES_POR_CICLO,
  LolNewsWorker,
} from '../src/workers/lolNewsWorker.js';
import type { BotDatabase } from '../src/db/database.js';
import type { LolNewsAnnouncement } from '../src/types/app.js';

/**
 * Pruebas del sistema de anuncios automáticos de noticias de League of
 * Legends: parseo del `__NEXT_DATA__` de ambos feeds, canonicalización de
 * URLs y GUID (deduplicación es-mx/es-es), fallback automático a es-es,
 * embed del anuncio, canal por defecto `1557863305224388648` y la política
 * del worker (primer arranque siembra sin publicar; tope por ciclo).
 */

/** URL canónica esperada para un slug interno de League. */
const BASE = 'https://www.leagueoflegends.com';

/** Item crudo de `articleCardGrid.items` (forma real del CMS de Riot). */
function itemNoticia(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    media: { url: 'https://cmsassets.rgpub.io/sanity/images/dsfx7636/news_live/abc-1920x1080.jpg' },
    title: 'Notas de la versión 26.24 de League of Legends',
    action: {
      type: 'weblink',
      payload: {
        url: '/es-mx/news/game-updates/league-of-legends-patch-26-24-notes',
        isExternal: false,
      },
    },
    analytics: { contentId: 'f5337a07-3d2b-4987-bb1f-10ca1af9c5c6.es-mx' },
    category: { machineName: 'game-updates', title: 'Actualizaciones del juego' },
    tags: [{ machineName: 'patch_notes', title: 'Patch Notes' }, { machineName: 'classic' }],
    description: { body: '<div>¡Les damos la bienvenida a la &uacute;ltima actualizaci&oacute;n!</div>' },
    publishedAt: '2026-12-08T19:00:00.000Z',
    ...overrides,
  };
}

/**
 * Construye una página de listado falsa con el `__NEXT_DATA__` embebido
 * (misma forma que el SSR real de leagueoflegends.com). El relleno garantiza
 * superar el mínimo de 1000 caracteres que exige la descarga.
 */
function construirHtmlNoticias(items: unknown[]): string {
  const data = {
    props: {
      pageProps: {
        page: {
          id: 'tag.patch_notes.es-mx',
          locale: 'es-mx',
          blades: [
            { type: 'rsoModal' },
            { type: 'TextMasthead', header: { title: 'Notas' } },
            { type: 'articleCardGrid', items, pager: { more: null } },
          ],
        },
      },
    },
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const relleno = '<!-- ' + 'relleno'.repeat(250) + ' -->';
  return `<!doctype html><html><head><script id="__NEXT_DATA__" type="application/json">${json}</script></head><body>${relleno}</body></html>`;
}

/** Respuesta HTTP falsa suficiente para `descargarPaginaNoticias`. */
function respuestaFalsa(html: string, status = 200): unknown {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => html,
  };
}

// ── Canonicalización de URLs (deduplicación entre regiones) ─────────────────

describe('canonicalizarUrlNoticia', () => {
  it('colapsa es-mx y es-es a la misma URL canónica', () => {
    const mx = canonicalizarUrlNoticia('/es-mx/news/game-updates/league-of-legends-patch-26-24-notes');
    const es = canonicalizarUrlNoticia('/es-es/news/game-updates/league-of-legends-patch-26-24-notes');
    expect(mx).toBe(`${BASE}/news/game-updates/league-of-legends-patch-26-24-notes`);
    expect(mx).toBe(es);
  });

  it('acepta URLs absolutas con o sin www y normaliza la barra final', () => {
    expect(canonicalizarUrlNoticia('https://www.leagueoflegends.com/es-mx/news/game-updates/notas-de-la-version-14-10/')).toBe(
      `${BASE}/news/game-updates/notas-de-la-version-14-10`,
    );
    expect(canonicalizarUrlNoticia('https://leagueoflegends.com/es-es/news/game-updates/patch-14-10-notes')).toBe(
      `${BASE}/news/game-updates/patch-14-10-notes`,
    );
  });

  it('rechaza enlaces externos, feeds y URLs inválidas', () => {
    expect(canonicalizarUrlNoticia('https://yearin.lol/campana')).toBeNull();
    expect(canonicalizarUrlNoticia(`${BASE}/es-mx/news/tags/patch-notes/`)).toBeNull();
    expect(canonicalizarUrlNoticia(`${BASE}/es-mx/news/game-updates/`)).toBeNull();
    expect(canonicalizarUrlNoticia(`${BASE}/es-mx/noticias`)).toBeNull();
    expect(canonicalizarUrlNoticia('no-es-una-url')).toBeNull();
    expect(canonicalizarUrlNoticia('')).toBeNull();
    expect(canonicalizarUrlNoticia(null)).toBeNull();
    expect(canonicalizarUrlNoticia(undefined)).toBeNull();
  });
});

// ── GUID normalizado (Riot comparte UUID entre regiones) ────────────────────

describe('extraerGuidNormalizado', () => {
  it('conserva el UUID y descarta el sufijo de locale', () => {
    expect(extraerGuidNormalizado('f5337a07-3d2b-4987-bb1f-10ca1af9c5c6.es-mx')).toBe(
      'f5337a07-3d2b-4987-bb1f-10ca1af9c5c6',
    );
    expect(extraerGuidNormalizado('f5337a07-3d2b-4987-bb1f-10ca1af9c5c6.es-es')).toBe(
      'f5337a07-3d2b-4987-bb1f-10ca1af9c5c6',
    );
  });

  it('descarta también el prefijo patchNote./article. (el CMS lo alterna)', () => {
    expect(extraerGuidNormalizado('patchNote.f9b9c125-2f9c-4d0c-b9cf-02b90d051ac6.es-es')).toBe(
      'f9b9c125-2f9c-4d0c-b9cf-02b90d051ac6',
    );
    expect(extraerGuidNormalizado('article.f5337a07-3d2b-4987-bb1f-10ca1af9c5c6.es-mx')).toBe(
      'f5337a07-3d2b-4987-bb1f-10ca1af9c5c6',
    );
  });

  it('devuelve null ante contenidoId ausente o sin UUID', () => {
    expect(extraerGuidNormalizado(undefined)).toBeNull();
    expect(extraerGuidNormalizado(null)).toBeNull();
    expect(extraerGuidNormalizado('sin-uuid-aqui')).toBeNull();
    expect(extraerGuidNormalizado(42)).toBeNull();
  });
});

// ── Resumen y validaciones auxiliares ────────────────────────────────────────

describe('resumenATextoPlano y esImagenPortadaValida', () => {
  it('convierte HTML a texto plano y decodifica entidades', () => {
    expect(resumenATextoPlano('<div>¡Les damos la &uacute;ltima actualizaci&oacute;n!</div>')).toBe(
      '¡Les damos la última actualización!',
    );
  });

  it('recorta sin romper palabras cuando puede', () => {
    const texto = 'palabra '.repeat(80).trim();
    const recortado = resumenATextoPlano(texto, 50);
    expect(recortado.length).toBeLessThanOrEqual(50);
    expect(recortado.endsWith(' ')).toBe(false);
  });

  it('valida solo imágenes https de longitud razonable', () => {
    expect(esImagenPortadaValida('https://cmsassets.rgpub.io/x.jpg')).toBe(true);
    expect(esImagenPortadaValida('http://insegura.com/x.jpg')).toBe(false);
    expect(esImagenPortadaValida(`https://e.com/${'a'.repeat(2100)}`)).toBe(false);
    expect(esImagenPortadaValida(42)).toBe(false);
  });
});

// ── Categoría y parseo del __NEXT_DATA__ ────────────────────────────────────

describe('derivarCategoria y extraerArticulosDeHtml', () => {
  it('deriva patch-notes por tag y game-updates por defecto', () => {
    expect(derivarCategoria(itemNoticia())).toBe('patch-notes');
    expect(derivarCategoria(itemNoticia({ tags: [{ machineName: 'classic' }] }))).toBe('game-updates');
    expect(derivarCategoria({ category: { machineName: 'patch-notes' } })).toBe('patch-notes');
  });

  it('parsea los items del grid de una página real (ambos feeds usan la misma forma)', () => {
    const html = construirHtmlNoticias([
      itemNoticia(),
      itemNoticia({
        title: 'Tu Resumen Anual de LoL ya está aquí',
        action: { type: 'weblink', payload: { url: 'https://yearin.lol/', isExternal: true } },
        tags: [],
      }),
      itemNoticia({
        title: 'Sin imagen',
        media: undefined,
      }),
    ]);
    const articulos = extraerArticulosDeHtml(html, 'patch-notes');
    // El enlace externo (yearin.lol) se descarta; los otros dos pasan.
    expect(articulos).toHaveLength(2);
    expect(articulos[0]?.title).toBe('Notas de la versión 26.24 de League of Legends');
    expect(articulos[0]?.category).toBe('patch-notes');
    expect(articulos[0]?.source).toBe('patch-notes');
    expect(articulos[0]?.canonicalUrl).toBe(
      `${BASE}/news/game-updates/league-of-legends-patch-26-24-notes`,
    );
    expect(articulos[0]?.imageUrl).toBe('https://cmsassets.rgpub.io/sanity/images/dsfx7636/news_live/abc-1920x1080.jpg');
    expect(articulos[0]?.summary).toBe('¡Les damos la bienvenida a la última actualización!');
    expect(articulos[0]?.guid).toBe('f5337a07-3d2b-4987-bb1f-10ca1af9c5c6');
    expect(articulos[1]?.imageUrl).toBeNull();
  });

  it('devuelve [] ante HTML sin __NEXT_DATA__, JSON roto o DOM cambiado', () => {
    expect(extraerArticulosDeHtml('<html><body>sin datos</body></html>', 'game-updates')).toEqual([]);
    expect(
      extraerArticulosDeHtml(
        '<script id="__NEXT_DATA__" type="application/json">{json-roto</script>',
        'game-updates',
      ),
    ).toEqual([]);
    expect(
      extraerArticulosDeHtml(
        construirHtmlNoticias([]),
        'game-updates',
      ),
    ).toEqual([]);
  });
});

// ── obtenerNoticiasLoL: fallback es-es y deduplicación ──────────────────────

describe('obtenerNoticiasLoL (fetch simulado)', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('usa es-mx cuando responde y deduplica artículos repetidos entre feeds', async () => {
    const htmlGrid = construirHtmlNoticias([itemNoticia()]);
    const fetchFalso = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/es-mx/')) return respuestaFalsa(htmlGrid);
      return respuestaFalsa('error', 500);
    });
    vi.stubGlobal('fetch', fetchFalso);

    const resultado = await obtenerNoticiasLoL();
    expect(resultado.localeUsado).toBe('es-mx');
    expect(resultado.errores).toEqual([]);
    // El mismo artículo aparece en ambos feeds: la URL canónica lo colapsa a uno.
    expect(resultado.articulos).toHaveLength(1);
    expect(resultado.articulos[0]?.canonicalUrl).toBe(
      `${BASE}/news/game-updates/league-of-legends-patch-26-24-notes`,
    );
    // Se intentó es-mx para ambos feeds y NUNCA es-es (no hizo falta).
    expect(fetchFalso).toHaveBeenCalledTimes(2);
  });

  it('hace fallback a es-es cuando es-mx responde 403 (sin tumbar el ciclo)', async () => {
    const itemEsEs = itemNoticia({
      action: {
        type: 'weblink',
        payload: { url: '/es-es/news/game-updates/league-of-legends-patch-26-24-notes', isExternal: false },
      },
      analytics: { contentId: 'f5337a07-3d2b-4987-bb1f-10ca1af9c5c6.es-es' },
    });
    const htmlEsEs = construirHtmlNoticias([itemEsEs]);
    const fetchFalso = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/es-mx/')) return respuestaFalsa('bloqueado', 403);
      return respuestaFalsa(htmlEsEs);
    });
    vi.stubGlobal('fetch', fetchFalso);

    const resultado = await obtenerNoticiasLoL();
    expect(resultado.localeUsado).toBe('es-es');
    expect(resultado.articulos).toHaveLength(1);
    // La canónica NO lleva locale: la noticia de es-es deduplica igual.
    expect(resultado.articulos[0]?.canonicalUrl).toBe(
      `${BASE}/news/game-updates/league-of-legends-patch-26-24-notes`,
    );
  });

  it('degrada sin lanzar cuando ambos locales fallan (429/500/HTML vacío)', async () => {
    const fetchFalso = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('game-updates')) return respuestaFalsa('rate-limited', 429);
      return respuestaFalsa('', 200);
    });
    vi.stubGlobal('fetch', fetchFalso);

    const resultado = await obtenerNoticiasLoL();
    expect(resultado.articulos).toEqual([]);
    expect(resultado.localeUsado).toBe('ninguno');
    expect(resultado.errores.length).toBeGreaterThan(0);
  });

  it('ordena los artículos del más reciente al más viejo', async () => {
    const html = construirHtmlNoticias([
      itemNoticia({
        title: 'Antigua',
        action: { type: 'weblink', payload: { url: '/es-mx/news/game-updates/vieja', isExternal: false } },
        publishedAt: '2026-10-01T18:00:00.000Z',
      }),
      itemNoticia({
        title: 'Reciente',
        action: { type: 'weblink', payload: { url: '/es-mx/news/game-updates/nueva', isExternal: false } },
        publishedAt: '2026-12-08T19:00:00.000Z',
      }),
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => respuestaFalsa(html)));

    const resultado = await obtenerNoticiasLoL();
    expect(resultado.articulos.map((a) => a.title)).toEqual(['Reciente', 'Antigua']);
  });
});

// ── Canal por defecto y fuentes ─────────────────────────────────────────────

describe('canal por defecto de anuncios de noticias', () => {
  it('fija 1557863305224388648 y NO pisa reportes ni chat general', () => {
    expect(LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID).toBe('1557863305224388648');
    expect(LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID).not.toBe(CANAL_ALERTAS_REPORTES_ID);
    expect(LOL_NEWS_ANNOUNCEMENTS_CHANNEL_ID).not.toBe(CHAT_LIGOLEYEN_CHANNEL_ID);
  });

  it('expone las fuentes es-mx (primarias) y es-es (fallback)', () => {
    const fuentes = urlsFuentesNoticias();
    expect(fuentes['es-mx']['game-updates']).toBe(`${BASE}/es-mx/news/game-updates/`);
    expect(fuentes['es-mx']['patch-notes']).toBe(`${BASE}/es-mx/news/tags/patch-notes/`);
    expect(fuentes['es-es']['game-updates']).toBe(`${BASE}/es-es/news/game-updates/`);
    expect(fuentes['es-es']['patch-notes']).toBe(`${BASE}/es-es/news/tags/patch-notes/`);
  });
});

// ── Embed del anuncio ───────────────────────────────────────────────────────

describe('buildLolNewsEmbed', () => {
  it('arma el embed con título enlazado, categoría, fecha e imagen', () => {
    const articulo = {
      canonicalUrl: `${BASE}/news/game-updates/league-of-legends-patch-26-24-notes`,
      guid: 'f5337a07-3d2b-4987-bb1f-10ca1af9c5c6',
      title: 'Notas de la versión 26.24 de League of Legends',
      category: 'patch-notes' as const,
      source: 'patch-notes',
      publishedAt: '2026-12-08T19:00:00.000Z',
      summary: '¡Bienvenido a la última actualización!',
      imageUrl: 'https://cmsassets.rgpub.io/x.jpg',
      sourceUrl: '/es-mx/news/game-updates/league-of-legends-patch-26-24-notes',
    };
    const embed = buildLolNewsEmbed(articulo);
    const datos = embed.data;
    expect(datos.title).toBe(articulo.title);
    expect(datos.url).toBe(articulo.canonicalUrl);
    expect(datos.image?.url).toBe(articulo.imageUrl);
    expect(datos.timestamp).toBe(articulo.publishedAt);
    const campos = datos.fields ?? [];
    expect(campos.some((c) => c.name === 'Categoría' && /Notas del parche/.test(c.value))).toBe(true);
  });

  it('funciona sin imagen, sin fecha y marca la versión de prueba', () => {
    const articulo = {
      canonicalUrl: `${BASE}/news/game-updates/x`,
      guid: null,
      title: 'Sin extras',
      category: 'game-updates' as const,
      source: 'game-updates',
      publishedAt: null,
      summary: '',
      imageUrl: null,
      sourceUrl: '/es-mx/news/game-updates/x',
    };
    const embed = buildLolNewsEmbedPrueba(articulo);
    expect(embed.data.image).toBeUndefined();
    expect(embed.data.timestamp).toBeDefined(); // fecha del momento
    expect(embed.data.footer?.text).toContain('PRUEBA');
  });
});

// ── Worker: política de primer arranque, deduplicación y tope por ciclo ─────

interface FilaFalsa extends LolNewsAnnouncement {}

/** Base de datos falsa con la superficie que el worker usa. */
function crearBdFalsa() {
  const filas = new Map<string, FilaFalsa>();
  let estadoGuardado: Record<string, unknown> | null = null;
  const bd = {
    async obtenerEstadoLolNews() {
      return { enabled: true, lastRunAt: null, lastResult: null, updatedAt: '' };
    },
    async guardarEstadoLolNews(datos: { enabled: boolean; lastRunAt: string | null; lastResult: Record<string, unknown> | null }) {
      estadoGuardado = { ...datos };
      return { ...datos, updatedAt: new Date().toISOString() };
    },
    get estado() {
      return estadoGuardado;
    },
    async contarLolNewsAnnouncements() {
      return filas.size;
    },
    async existeLolNewsAnnouncement(canonicalUrl: string) {
      return filas.has(canonicalUrl);
    },
    async existeLolNewsGuid(guid: string) {
      if (!guid) return false;
      for (const fila of filas.values()) if (fila.guid === guid) return true;
      return false;
    },
    async guardarLolNewsAnnouncement(datos: LolNewsAnnouncement) {
      if (!filas.has(datos.canonicalUrl)) filas.set(datos.canonicalUrl, datos);
    },
    async getBotChannel() {
      return null; // sin override: usa el canal fijo por defecto
    },
  };
  return { bd: bd as unknown as BotDatabase, filas, get estadoGuardado() { return estadoGuardado; } };
}

/** Canal falso que captura los envíos. */
function crearCanalFalso() {
  const enviados: Array<{ embeds: unknown[]; allowedMentions: unknown }> = [];
  return {
    enviados,
    cliente: {
      channels: {
        fetch: vi.fn(async () => ({
          isSendable: () => true,
          send: vi.fn(async (payload: { embeds: unknown[]; allowedMentions: unknown }) => {
            enviados.push(payload);
            return { channelId: '1557863305224388648', id: `msg-${enviados.length}` };
          }),
        })),
      },
    } as unknown as Client,
  };
}

describe('LolNewsWorker', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('primer arranque (tabla vacía): siembra TODO el historial y publica SOLO el más reciente', async () => {
    const html = construirHtmlNoticias([
      itemNoticia({ publishedAt: '2026-12-08T19:00:00.000Z' }),
      itemNoticia({
        title: 'Vieja',
        action: { type: 'weblink', payload: { url: '/es-mx/news/game-updates/vieja', isExternal: false } },
        publishedAt: '2026-11-01T18:00:00.000Z',
      }),
      itemNoticia({
        title: 'Más vieja',
        action: { type: 'weblink', payload: { url: '/es-mx/news/game-updates/mas-vieja', isExternal: false } },
        publishedAt: '2026-10-01T18:00:00.000Z',
      }),
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => respuestaFalsa(html)));

    const envoltorio = crearBdFalsa();
    const { bd, filas } = envoltorio;
    const { cliente, enviados } = crearCanalFalso();
    const worker = new LolNewsWorker({ client: cliente, context: { database: bd } as never });

    await worker.tick();

    // Historial completo sembrado (3 artículos).
    expect(filas.size).toBe(3);
    // Solo el más reciente se publica (y queda registrado como publicado).
    expect(enviados).toHaveLength(1);
    const tituloPublicado = (enviados[0]?.embeds[0] as { data?: { title?: string } }).data?.title;
    expect(tituloPublicado).toBe('Notas de la versión 26.24 de League of Legends');
    const publicada = [...filas.values()].find((f) => f.status === 'publicado');
    expect(publicada?.title).toBe('Notas de la versión 26.24 de League of Legends');
    expect(publicada?.messageId).toBe('msg-1');
    // Sin ping en el envío (política del canal de anuncios).
    expect(enviados[0]?.allowedMentions).toEqual({ parse: [] });
    // El diagnóstico del ciclo quedó guardado (leído del envoltorio, no antes).
    expect(envoltorio.estadoGuardado).not.toBeNull();
    expect((envoltorio.estadoGuardado?.lastResult as Record<string, unknown>).primerArranque).toBe(true);
  });

  it('ciclo normal: publica los nuevos más viejos primero con tope por ciclo', async () => {
    // Sembrado previo: una fila ya existente (no primer arranque).
    const { bd, filas } = crearBdFalsa();
    await bd.guardarLolNewsAnnouncement({
      canonicalUrl: `${BASE}/news/game-updates/yaa-registrada`,
      guid: null,
      source: 'game-updates',
      category: 'game-updates',
      title: 'Ya registrada',
      summary: null,
      imageUrl: null,
      publishedAt: '2026-09-01T18:00:00.000Z',
      status: 'sembrado',
      channelId: null,
      messageId: null,
    });

    const html = construirHtmlNoticias(
      [1, 2, 3, 4, 5].map((n) =>
        itemNoticia({
          title: `Nueva ${n}`,
          action: { type: 'weblink', payload: { url: `/es-mx/news/game-updates/nueva-${n}`, isExternal: false } },
          publishedAt: `2026-12-0${n}T18:00:00.000Z`,
        }),
      ),
    );
    vi.stubGlobal('fetch', vi.fn(async () => respuestaFalsa(html)));

    const { cliente, enviados } = crearCanalFalso();
    const worker = new LolNewsWorker({ client: cliente, context: { database: bd } as never });
    await worker.tick();

    // Tope por ciclo respetado.
    expect(enviados).toHaveLength(LOL_NEWS_MAX_PUBLICACIONES_POR_CICLO);
    // Los más VIEJOS primero (orden cronológico: nueva-1 → nueva-3).
    const titulos = enviados.map(
      (envio) => (envio.embeds[0] as { data?: { title?: string } }).data?.title,
    );
    expect(titulos).toEqual(['Nueva 1', 'Nueva 2', 'Nueva 3']);
    // Publicadas quedan registradas; las 2 restantes NO se marcan (reintentan luego).
    const publicadas = [...filas.values()].filter((f) => f.status === 'publicado');
    expect(publicadas.map((f) => f.title).sort()).toEqual(['Nueva 1', 'Nueva 2', 'Nueva 3']);
  });

  it('deduplica por GUID entre regiones (slug distinto, mismo UUID)', async () => {
    const { bd, filas } = crearBdFalsa();
    await bd.guardarLolNewsAnnouncement({
      canonicalUrl: `${BASE}/news/game-updates/notas-de-la-version-14-10`,
      guid: 'f9b9c125-2f9c-4d0c-b9cf-02b90d051ac6',
      source: 'game-updates',
      category: 'game-updates',
      title: 'Notas 14.10 (es-mx)',
      summary: null,
      imageUrl: null,
      publishedAt: '2024-05-01T18:00:00.000Z',
      status: 'publicado',
      channelId: null,
      messageId: null,
    });

    const html = construirHtmlNoticias([
      itemNoticia({
        action: { type: 'weblink', payload: { url: '/es-es/news/game-updates/patch-14-10-notes', isExternal: false } },
        analytics: { contentId: 'patchNote.f9b9c125-2f9c-4d0c-b9cf-02b90d051ac6.es-es' },
        title: 'Patch 14.10 notes (es-es)',
        publishedAt: '2024-05-01T18:00:00.000Z',
      }),
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => respuestaFalsa(html)));

    const { cliente, enviados } = crearCanalFalso();
    const worker = new LolNewsWorker({ client: cliente, context: { database: bd } as never });
    await worker.tick();

    // El equivalente es-es NO se publica ni se registra (mismo GUID).
    expect(enviados).toHaveLength(0);
    expect(filas.size).toBe(1);
  });
});
