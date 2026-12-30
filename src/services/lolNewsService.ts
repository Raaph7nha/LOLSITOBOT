import type { LolNewsArticle, LolNewsCategory } from '../types/app.js';
import { logger } from '../utils/logger.js';

/**
 * Extractor de noticias de League of Legends para los anuncios automáticos del
 * worker `lolNewsWorker`.
 *
 * Fuentes (primarias es-mx, fallback automático es-es):
 * - `https://www.leagueoflegends.com/es-mx/news/game-updates/`
 * - `https://www.leagueoflegends.com/es-mx/news/tags/patch-notes/`
 * - fallback: `https://www.leagueoflegends.com/es-es/news/...` (equivalentes).
 *
 * Las páginas son Next.js con SSR: los artículos viven en el JSON embebido
 * `__NEXT_DATA__` → `props.pageProps.page.blades[type=articleCardGrid].items`
 * (el HTML visible trae la imagen como placeholder lazy, así que el JSON es la
 * fuente autoritativa: título, categoría, fecha, resumen, URL e imagen).
 *
 * Robustez: cada descarga maneja timeout, 403, 429, HTML vacío y cambios de
 * DOM (ausencia de `__NEXT_DATA__`/grid) devolviendo errores de diagnóstico
 * SIN lanzar — un fallo de una fuente nunca tumbar el worker ni al bot.
 *
 * Deduplicación: `canonicalizarUrlNoticia` quita el prefijo de locale
 * (`/es-mx/` vs `/es-es/`) para que la misma noticia en ambas regiones colapse
 * a una sola URL canónica; `extraerGuidNormalizado` hace lo propio con el
 * `analytics.contentId` de Riot (mismo UUID, sufijo de locale distinto).
 */

/** Base canónica de las noticias de League (sin locale). */
const BASE_NOTICIAS = 'https://www.leagueoflegends.com';

/** Timeout de cada descarga de página (ms). */
const DESCARGA_TIMEOUT_MS = 20_000;

/** Longitud mínima plausible de una página de listado (HTML vacío → fallo). */
const HTML_MINIMO_VALIDO = 1000;

/** Feeds por locale: clave interna → URL de la página de listado. */
const FUENTES_NOTICIAS: Record<'es-mx' | 'es-es', Record<LolNewsCategory, string>> = {
  'es-mx': {
    'game-updates': `${BASE_NOTICIAS}/es-mx/news/game-updates/`,
    'patch-notes': `${BASE_NOTICIAS}/es-mx/news/tags/patch-notes/`,
  },
  'es-es': {
    'game-updates': `${BASE_NOTICIAS}/es-es/news/game-updates/`,
    'patch-notes': `${BASE_NOTICIAS}/es-es/news/tags/patch-notes/`,
  },
};

/** Headers de navegador para evitar el 403 del CDN de Riot. */
const HEADERS_DESCARGA: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8',
};

/** Resultado de descargar una página (nunca lanza). */
export interface ResultadoDescarga {
  ok: boolean;
  html?: string;
  status?: number;
  error?: string;
}

/**
 * Descarga una página de listado con timeout y clasificación de fallos
 * (403/429/HTTP/HTML vacío). Nunca lanza: devuelve `{ ok: false, error }`.
 */
export async function descargarPaginaNoticias(url: string): Promise<ResultadoDescarga> {
  try {
    const respuesta = await fetch(url, {
      headers: HEADERS_DESCARGA,
      signal: AbortSignal.timeout(DESCARGA_TIMEOUT_MS),
    });
    if (respuesta.status === 403) return { ok: false, status: 403, error: 'HTTP 403 (bloqueado)' };
    if (respuesta.status === 429) return { ok: false, status: 429, error: 'HTTP 429 (rate limit)' };
    if (!respuesta.ok) {
      return { ok: false, status: respuesta.status, error: `HTTP ${respuesta.status}` };
    }
    const html = await respuesta.text();
    if (!html || html.length < HTML_MINIMO_VALIDO) {
      return { ok: false, error: 'HTML vacío o demasiado corto' };
    }
    return { ok: true, html };
  } catch (error) {
    const mensaje = error instanceof Error ? error.message : String(error);
    return { ok: false, error: mensaje };
  }
}

/**
 * Canonicaliza la URL de una noticia quitando el prefijo de locale:
 * `/es-mx/news/game-updates/<slug>` y `/es-es/news/game-updates/<slug>`
 * colapsan a `https://www.leagueoflegends.com/news/game-updates/<slug>`.
 * Devuelve null si no es una noticia interna de League (enlaces externos,
 * otras secciones o URLs inválidas).
 */
export function canonicalizarUrlNoticia(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || !url.trim()) return null;
  let absoluta = url.trim();
  if (absoluta.startsWith('/')) absoluta = `${BASE_NOTICIAS}${absoluta}`;

  let parsed: URL;
  try {
    parsed = new URL(absoluta);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
  if (host !== 'leagueoflegends.com') return null;

  // Busca el segmento `/news/` y toma la ruta desde ahí (ignorando cualquier
  // prefijo de locale anterior). Solo acepta noticias internas (`/news/...`).
  const indiceNews = parsed.pathname.indexOf('/news/');
  if (indiceNews === -1) return null;
  let ruta = parsed.pathname.slice(indiceNews); // `/news/...`
  ruta = ruta.replace(/\/+$/, ''); // sin barra final
  if (ruta.length <= '/news/'.length) return null; // `/news` a secas no es artículo

  // Rechaza páginas de listado/agregador (`/news/tags/...`, `/news/game-updates`
  // sin slug) para no tratar URLs de feed como artículos.
  const segmentos = ruta.split('/').filter(Boolean); // ['news', <categoria>, <slug?>]
  if (segmentos.length < 3) return null;
  if (segmentos[1] === 'tags') return null;

  return `${BASE_NOTICIAS}${ruta}`;
}

/**
 * Normaliza el `analytics.contentId` de Riot a un GUID estable entre regiones:
 * reduce al UUID puro, descartando el sufijo de locale (`.es-mx`/`.es-es`) y
 * cualquier prefijo (`patchNote.`/`article.`, que el CMS alterna). Ejemplos:
 * - `f5337a07-3d2b-4987-bb1f-10ca1af9c5c6.es-mx` → `f5337a07-...-10ca1af9c5c6`
 * - `patchNote.f9b9c125-2f9c-4d0c-b9cf-02b90d051ac6.es-es` → `f9b9c125-...-02b90d051ac6`
 */
export function extraerGuidNormalizado(contentId: unknown): string | null {
  if (typeof contentId !== 'string' || !contentId.trim()) return null;
  const coincide = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
    contentId,
  );
  // `noUncheckedIndexedAccess`: el grupo de captura puede no existir (undefined).
  return coincide?.[1] ?? null;
}

/**
 * Entidades HTML nombradas frecuentes en los resúmenes del CMS de Riot
 * (acentos del español, signos y tipografía). `amp` se maneja aparte (al
 * final) para no romper las demás secuencias.
 */
const ENTIDADES_NOMBRADAS: Record<string, string> = {
  aacute: 'á', Aacute: 'Á', eacute: 'é', Eacute: 'É', iacute: 'í', Iacute: 'Í',
  oacute: 'ó', Oacute: 'Ó', uacute: 'ú', Uacute: 'Ú', ntilde: 'ñ', Ntilde: 'Ñ',
  uuml: 'ü', Uuml: 'Ü', iexcl: '¡', iquest: '¿', nbsp: ' ',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…',
  mdash: '—', ndash: '–', middot: '·', laquo: '«', raquo: '»',
};

/**
 * Convierte el cuerpo HTML de un resumen en texto plano: quita tags, decodifica
 * entidades (numéricas y nombradas: acentos del español), colapsa espacios y
 * limita a `maximo` caracteres (sin cortar palabras a la mitad cuando se
 * puede). Vacío si no hay texto.
 */
export function resumenATextoPlano(html: unknown, maximo = 300): string {
  if (typeof html !== 'string' || !html.trim()) return '';
  const sinTags = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  const decodificado = sinTags
    .replace(/&#(\d+);/g, (_, codigo: string) => {
      const punto = Number.parseInt(codigo, 10);
      return Number.isFinite(punto) && punto > 0 ? String.fromCodePoint(punto) : ' ';
    })
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (entidad, nombre: string) =>
      ENTIDADES_NOMBRADAS[nombre] ?? ENTIDADES_NOMBRADAS[nombre.toLowerCase()] ?? entidad,
    )
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'");
  const colapsado = decodificado.replace(/\s+/g, ' ').trim();
  if (colapsado.length <= maximo) return colapsado;
  const cortado = colapsado.slice(0, maximo);
  const ultimoEspacio = cortado.lastIndexOf(' ');
  return (ultimoEspacio > maximo * 0.6 ? cortado.slice(0, ultimoEspacio) : cortado).trimEnd();
}

/** ¿La URL es una imagen https plausible para usar como portada del embed? */
export function esImagenPortadaValida(valor: unknown): boolean {
  return (
    typeof valor === 'string' &&
    valor.trim().length > 0 &&
    valor.trim().length <= 2048 &&
    /^https:\/\//i.test(valor.trim())
  );
}

/** Determina la categoría semántica a partir de `tags` y `category.machineName`. */
export function derivarCategoria(item: Record<string, unknown>): LolNewsCategory {
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const tienePatchNotes = tags.some((tag) => {
    if (!tag || typeof tag !== 'object') return false;
    const machineName = (tag as { machineName?: unknown }).machineName;
    return typeof machineName === 'string' && machineName.toLowerCase().replace(/-/g, '_') === 'patch_notes';
  });
  if (tienePatchNotes) return 'patch-notes';
  const category = item.category;
  const machineName =
    category && typeof category === 'object'
      ? (category as { machineName?: unknown }).machineName
      : undefined;
  if (typeof machineName === 'string' && machineName.toLowerCase() === 'patch-notes') return 'patch-notes';
  return 'game-updates';
}

/** Extrae la URL interna de un item (`action.payload.url`); null si es externa. */
function urlInternaItem(item: Record<string, unknown>): string | null {
  const action = item.action;
  if (!action || typeof action !== 'object') return null;
  const payload = (action as { payload?: unknown }).payload;
  if (!payload || typeof payload !== 'object') return null;
  const registro = payload as { url?: unknown; isExternal?: unknown };
  if (registro.isExternal === true) return null;
  return typeof registro.url === 'string' ? registro.url : null;
}

/**
 * Convierte un item crudo de `articleCardGrid.items` en un `LolNewsArticle`
 * normalizado. Devuelve null si el item no es una noticia interna utilizable
 * (enlace externo, sin URL canónica, sin título). `source` es el feed del que
 * proviene (`game-updates`/`patch-notes`).
 */
export function mapearItemANoticia(
  item: unknown,
  source: LolNewsCategory,
): LolNewsArticle | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const registro = item as Record<string, unknown>;

  const urlOriginal = urlInternaItem(registro);
  if (urlOriginal === null) return null;
  const canonicalUrl = canonicalizarUrlNoticia(urlOriginal);
  if (canonicalUrl === null) return null;

  const title = typeof registro.title === 'string' ? registro.title.replace(/\s+/g, ' ').trim() : '';
  if (!title) return null;

  const media = registro.media;
  const imageMedia = registro.imageMedia;
  const imageUrlRaw =
    media && typeof media === 'object'
      ? (media as { url?: unknown }).url
      : undefined;
  const imageUrlAlt =
    imageMedia && typeof imageMedia === 'object'
      ? (imageMedia as { url?: unknown }).url
      : undefined;
  const imageUrl = esImagenPortadaValida(imageUrlRaw)
    ? (imageUrlRaw as string).trim()
    : esImagenPortadaValida(imageUrlAlt)
      ? (imageUrlAlt as string).trim()
      : null;

  const description = registro.description;
  const summary =
    description && typeof description === 'object'
      ? resumenATextoPlano((description as { body?: unknown }).body)
      : '';

  const analytics = registro.analytics;
  const contentId =
    analytics && typeof analytics === 'object'
      ? (analytics as { contentId?: unknown }).contentId
      : undefined;

  const publishedAtRaw = registro.publishedAt;
  const publishedAt =
    typeof publishedAtRaw === 'string' && publishedAtRaw.trim() ? publishedAtRaw.trim() : null;

  return {
    canonicalUrl,
    guid: extraerGuidNormalizado(contentId),
    title,
    category: derivarCategoria(registro),
    source,
    publishedAt,
    summary,
    imageUrl,
    sourceUrl: urlOriginal,
  };
}

/**
 * Extrae los artículos de una página de listado parseando el JSON
 * `__NEXT_DATA__` (fuente autoritativa que incluye la imagen de portada).
 * Devuelve `[]` si no hay `__NEXT_DATA__`, no es JSON válido o cambió el DOM
 * (sin blade `articleCardGrid`) — cambio de DOM tolerado sin lanzar.
 */
export function extraerArticulosDeHtml(html: string, source: LolNewsCategory): LolNewsArticle[] {
  if (typeof html !== 'string' || !html.includes('__NEXT_DATA__')) return [];
  const coincide = /__NEXT_DATA__"\s+type="application\/json"\s*>(.*?)<\/script>/s.exec(html);
  if (!coincide) return [];

  let data: unknown;
  try {
    data = JSON.parse(coincide[1] ?? '');
  } catch {
    logger.warn('El JSON __NEXT_DATA__ de las noticias de LoL no es válido', { source });
    return [];
  }

  const page = (data as { props?: { pageProps?: { page?: Record<string, unknown> } } })?.props
    ?.pageProps?.page;
  const blades = Array.isArray(page?.blades) ? page.blades : [];
  const grid = blades.find(
    (blade) => blade && typeof blade === 'object' && (blade as { type?: unknown }).type === 'articleCardGrid',
  );
  const items = Array.isArray(grid?.items) ? (grid as { items: unknown[] }).items : [];
  if (items.length === 0) return [];

  const articulos: LolNewsArticle[] = [];
  for (const item of items) {
    const noticia = mapearItemANoticia(item, source);
    if (noticia !== null) articulos.push(noticia);
  }
  return articulos;
}

/** Resultado del scrapeo completo (ambos feeds, con fallback de locale). */
export interface ResultadoScrapeLoLNews {
  /** Artículos únicos (deduplicados por URL canónica), más recientes primero. */
  articulos: LolNewsArticle[];
  /** Locale(s) que respondieron con datos: `es-mx`, `es-es` o `mixto`. */
  localeUsado: 'es-mx' | 'es-es' | 'mixto' | 'ninguno';
  /** Diagnóstico de fallos por fuente (vacío si todo fue bien). Nunca lanza. */
  errores: string[];
}

/**
 * Obtiene las noticias de LoL combinando los feeds `game-updates` y
 * `patch-notes`. Para cada feed intenta primero es-mx y, si falla o viene
 * vacío, hace fallback a es-es. Deduplica por URL canónica (la misma noticia
 * en ambas regiones/feeds cuenta una sola vez) y ordena por fecha desc.
 *
 * Nunca lanza: los fallos de descarga/DOM se acumulan en `errores` y el
 * resultado degrada a menos artículos (o a ninguno), sin tumbar al worker.
 */
export async function obtenerNoticiasLoL(): Promise<ResultadoScrapeLoLNews> {
  const errores: string[] = [];
  const porCanonical = new Map<string, LolNewsArticle>();
  const localesConExito = new Set<'es-mx' | 'es-es'>();

  const feeds: LolNewsCategory[] = ['game-updates', 'patch-notes'];
  for (const feed of feeds) {
    // Intento es-mx → fallback es-es por feed.
    let articulosDelFeed: LolNewsArticle[] = [];
    for (const locale of ['es-mx', 'es-es'] as const) {
      const url = FUENTES_NOTICIAS[locale][feed];
      const descarga = await descargarPaginaNoticias(url);
      if (!descarga.ok || descarga.html === undefined) {
        errores.push(`${locale}/${feed}: ${descarga.error ?? 'fallo desconocido'}`);
        continue;
      }
      const articulos = extraerArticulosDeHtml(descarga.html, feed);
      if (articulos.length === 0) {
        errores.push(`${locale}/${feed}: sin artículos (¿cambio de DOM?)`);
        continue;
      }
      articulosDelFeed = articulos;
      localesConExito.add(locale);
      break; // es-mx funcionó (o es-es de fallback): no seguir probando locales.
    }
    for (const articulo of articulosDelFeed) {
      if (!porCanonical.has(articulo.canonicalUrl)) {
        porCanonical.set(articulo.canonicalUrl, articulo);
      }
    }
  }

  const articulos = [...porCanonical.values()].sort((a, b) => {
    const fechaA = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const fechaB = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    if (Number.isNaN(fechaA) || Number.isNaN(fechaB)) return 0;
    return fechaB - fechaA;
  });

  let localeUsado: ResultadoScrapeLoLNews['localeUsado'] = 'ninguno';
  if (localesConExito.size === 2) localeUsado = 'mixto';
  else if (localesConExito.has('es-mx')) localeUsado = 'es-mx';
  else if (localesConExito.has('es-es')) localeUsado = 'es-es';

  return { articulos, localeUsado, errores };
}

/** Expone las URLs de fuente (para pruebas y diagnóstico del panel). */
export function urlsFuentesNoticias(): Record<'es-mx' | 'es-es', Record<LolNewsCategory, string>> {
  return FUENTES_NOTICIAS;
}