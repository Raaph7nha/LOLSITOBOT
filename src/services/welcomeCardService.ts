import { Jimp, loadFont, measureText } from 'jimp';
import {
  SANS_128_BLACK,
  SANS_128_WHITE,
  SANS_16_BLACK,
  SANS_16_WHITE,
  SANS_32_BLACK,
  SANS_32_WHITE,
  SANS_64_BLACK,
  SANS_64_WHITE,
} from 'jimp/fonts';
import type { DiscordWelcomeConfig } from '../types/app.js';
import { logger } from '../utils/logger.js';

/**
 * Compositor de la tarjeta de bienvenida del panel `/admin`
 * (`discord_welcome_config`): compone en memoria un PNG 1024×512 con
 *
 * 1. **Fondo** (`backgroundUrl`): escalado `cover` centrado (llena y recorta).
 *    Si falta la URL o la descarga falla → fondo degradado azul/púrpura con
 *    resplandor dorado central (fallback seguro, nunca se publica sin imagen).
 * 2. **Avatar del miembro**: círculo de 256 px centrado en el lienzo. Si la
 *    descarga del avatar falla (CDN caído, timeout) la capa se OMITE y la
 *    tarjeta continúa (tolerancia explícita a fallos de avatar).
 * 3. **Marco/círculo central** (`frameUrl`, opcional): superpuesto con alpha
 *    (escalado proporcional centrado, sin deformar ni letterbox) DEBAJO del
 *    texto superior.
 * 4. **Texto superior** (`topText`): fuente bitmap open-sans empaquetada con
 *    jimp (blanca con sombra negra, se elige el mayor tamaño que quepa en
 *    1024×512). Caracteres fuera del Latin-1 que cubre la fuente se descartan.
 *
 * Caché en memoria (sin persistencia extra):
 * - Configuración activa: TTL 60 s + invalidación explícita tras guardar
 *   (`invalidarConfiguracionBienvenida`), para no golpear Neon en cada
 *   `guildMemberAdd`.
 * - Imágenes de fondo/marco descargadas: TTL 10 min por URL (mismo fondo para
 *   todos los miembros → una sola descarga).
 * - Fuentes bitmap: cargadas una vez por proceso.
 *
 * `componerTarjetaBienvenida` NUNCA lanza: cada capa captura sus errores,
 * degrada a su fallback y reporta en `capas`/`usoFallback` para logs y pruebas.
 */

/** Tipo de instancia de jimp 2.x (derivado de `Jimp.read`, sin imports extra). */
type ImagenJimp = Awaited<ReturnType<typeof Jimp.read>>;
/** Fuente bitmap open-sans cargada con `loadFont`. */
type FuenteBitmap = Awaited<ReturnType<typeof loadFont>>;

/** Texto superior por defecto de la tarjeta de bienvenida. */
export const WELCOME_TOP_TEXT_DEFAULT = 'BIENVENIDO A LIGOLEYEN';

/** Dimensiones del lienzo de la tarjeta (px, relación 2:1). */
export const WELCOME_CARD_ANCHO = 1024;
export const WELCOME_CARD_ALTO = 512;

/** Nombre del archivo adjunto de la tarjeta en Discord. */
export const WELCOME_CARD_FILENAME = 'bienvenida.png';

/** Límite del texto superior (caracteres; la fuente lo soporta de sobremana). */
export const WELCOME_TOP_TEXT_MAX = 60;

/** Tamaño máximo de imagen de fondo/marco (8 MB, mismo límite que el panel). */
export const WELCOME_IMAGEN_MAX_BYTES = 8 * 1024 * 1024;

/** TTL de la caché en memoria de la configuración activa (ms). */
const CONFIG_CACHE_TTL_MS = 60_000;

/** TTL de la caché en memoria de imágenes descargadas (ms). */
const IMAGEN_CACHE_TTL_MS = 10 * 60_000;

/** Entradas máximas de la caché de imágenes (fondo + marco por guild). */
const IMAGEN_CACHE_MAX = 12;

/** Timeout de descarga de imágenes remotas (ms). */
const DESCARGA_TIMEOUT_MS = 15_000;

/** Diámetro del círculo central del avatar (px). */
const AVATAR_DIAMETRO = 256;

/** Margen lateral mínimo del texto superior (px totales, 96 = 48 por lado). */
const MARGEN_TEXTO_PX = 96;

/** Tamaños de fuente bitmap intentados en orden (el mayor que quepa). */
const TAMANOS_FUENTE = [128, 64, 32, 16] as const;

// ── Configuración activa (caché en memoria + fallback seguro) ────────────────

/** Almacén mínimo de configuración (lo implementa `BotDatabase`). */
export interface WelcomeConfigStore {
  obtenerConfigBienvenida(): Promise<DiscordWelcomeConfig | null>;
}

/** Configuración por defecto: tarjeta DESACTIVADA (embed clásico de siempre). */
export const CONFIG_BIENVENIDA_DEFECTO: DiscordWelcomeConfig = {
  enabled: false,
  backgroundUrl: null,
  frameUrl: null,
  topText: WELCOME_TOP_TEXT_DEFAULT,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
};

interface EntradaConfigCache {
  valor: DiscordWelcomeConfig | null;
  expiresAt: number;
}

/** Caché en memoria de la configuración activa (fila única; null = sin fila). */
let cacheConfig: EntradaConfigCache | null = null;

/**
 * Configuración activa de la bienvenida con caché en memoria (TTL 60 s):
 * si la fila aún no existe devuelve la configuración por defecto
 * (`enabled: false` → el flujo de `guildMemberAdd` mantiene el embed clásico).
 * Nunca lanza: un fallo de BD degrada a la configuración por defecto.
 */
export async function obtenerConfiguracionBienvenida(
  store: WelcomeConfigStore,
): Promise<DiscordWelcomeConfig> {
  const ahora = Date.now();
  if (cacheConfig !== null && cacheConfig.expiresAt > ahora) {
    return cacheConfig.valor ?? CONFIG_BIENVENIDA_DEFECTO;
  }
  let valor: DiscordWelcomeConfig | null = null;
  try {
    valor = await store.obtenerConfigBienvenida();
  } catch (error) {
    logger.warn('No se pudo leer la configuración de bienvenida; se usa el defecto', { error });
  }
  cacheConfig = { valor, expiresAt: ahora + CONFIG_CACHE_TTL_MS };
  return valor ?? CONFIG_BIENVENIDA_DEFECTO;
}

/** Invalida la caché de configuración (tras guardar desde el panel). */
export function invalidarConfiguracionBienvenida(): void {
  cacheConfig = null;
}

// ── Validaciones puras (testeables) ──────────────────────────────────────────

/** ¿La URL es válida para el fondo/marco de la tarjeta (solo `https://`)? */
export function esUrlImagenBienvenidaValida(valor: unknown): boolean {
  return (
    typeof valor === 'string' &&
    valor.trim().length > 0 &&
    valor.trim().length <= 512 &&
    /^https:\/\//i.test(valor.trim())
  );
}

/**
 * Sanea el texto superior para quemarlo en la tarjeta: colapsa espacios,
 * pasa a mayúsculas, descarta caracteres fuera del Latin-1 imprimible (la
 * fuente bitmap open-sans los cubriría como `?`) y limita a 60 caracteres.
 */
export function sanearTextoBienvenida(valor: unknown): string {
  if (typeof valor !== 'string') return '';
  const limpio = valor
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .replace(/[\x00-\x1F\x7F-\x9F]/g, '')
    .replace(/[^\x20-\xFF]/g, '');
  return limpio.slice(0, WELCOME_TOP_TEXT_MAX);
}

// ── Caché de imágenes descargadas ────────────────────────────────────────────

interface EntradaImagenCache {
  buffer: Buffer;
  expiresAt: number;
}

/** Caché en memoria URL → buffer (fondo/marco se reutilizan entre miembros). */
const cacheImagenes = new Map<string, EntradaImagenCache>();

function guardarImagenEnCache(url: string, buffer: Buffer): void {
  cacheImagenes.set(url, { buffer, expiresAt: Date.now() + IMAGEN_CACHE_TTL_MS });
  while (cacheImagenes.size > IMAGEN_CACHE_MAX) {
    const masVieja = cacheImagenes.keys().next().value;
    if (masVieja === undefined) break;
    cacheImagenes.delete(masVieja);
  }
}

/** Vacía la caché de imágenes (uso interno de pruebas). */
export function limpiarCacheImagenesBienvenida(): void {
  cacheImagenes.clear();
}

/**
 * Descarga una imagen de la tarjeta con validación de tamaño/MIME y caché en
 * memoria. Null si la URL no es https, la descarga falla (timeout/red), el
 * Content-Type no es imagen o supera 8 MB. Nunca lanza.
 */
export async function descargarImagenBienvenida(url: string): Promise<Buffer | null> {
  if (!esUrlImagenBienvenidaValida(url)) return null;
  const clave = url.trim();

  const cacheada = cacheImagenes.get(clave);
  if (cacheada !== undefined && cacheada.expiresAt > Date.now()) return cacheada.buffer;

  try {
    const respuesta = await fetch(clave, {
      signal: AbortSignal.timeout(DESCARGA_TIMEOUT_MS),
    });
    if (!respuesta.ok) {
      logger.warn('La descarga de una imagen de bienvenida recibió HTTP no-2xx', {
        url: clave,
        status: respuesta.status,
      });
      return null;
    }
    const contentType = (respuesta.headers.get('content-type') ?? '').toLowerCase();
    if (contentType && !contentType.startsWith('image/')) {
      logger.warn('Una URL de la tarjeta de bienvenida no apunta a una imagen', {
        url: clave,
        contentType,
      });
      return null;
    }
    const buffer = Buffer.from(await respuesta.arrayBuffer());
    if (buffer.length === 0 || buffer.length > WELCOME_IMAGEN_MAX_BYTES) {
      logger.warn('Una imagen de la tarjeta de bienvenida está vacía o supera 8 MB', {
        url: clave,
        bytes: buffer.length,
      });
      return null;
    }
    guardarImagenEnCache(clave, buffer);
    return buffer;
  } catch (error) {
    logger.warn('No se pudo descargar una imagen de la tarjeta de bienvenida', {
      url: clave,
      error,
    });
    return null;
  }
}

// ── Fuentes bitmap (cargadas una vez por proceso) ────────────────────────────

/** Rutas empaquetadas de las fuentes open-sans de jimp (blanca + negra/sombra). */
const RUTAS_FUENTE: Record<(typeof TAMANOS_FUENTE)[number], { blanca: string; negra: string }> = {
  128: { blanca: SANS_128_WHITE, negra: SANS_128_BLACK },
  64: { blanca: SANS_64_WHITE, negra: SANS_64_BLACK },
  32: { blanca: SANS_32_WHITE, negra: SANS_32_BLACK },
  16: { blanca: SANS_16_WHITE, negra: SANS_16_BLACK },
};

/** Caché de fuentes cargadas por tamaño (evita releer el .fnt/.png). */
const cacheFuentes = new Map<number, Promise<{ blanca: FuenteBitmap; negra: FuenteBitmap }>>();

function obtenerParFuentes(tamano: (typeof TAMANOS_FUENTE)[number]): Promise<{
  blanca: FuenteBitmap;
  negra: FuenteBitmap;
}> {
  const existente = cacheFuentes.get(tamano);
  if (existente) return existente;
  const rutas = RUTAS_FUENTE[tamano];
  const carga = Promise.all([loadFont(rutas.blanca), loadFont(rutas.negra)]).then(
    ([blanca, negra]) => ({ blanca, negra }),
  );
  cacheFuentes.set(tamano, carga);
  return carga;
}

// ── Composición ──────────────────────────────────────────────────────────────

/** Opciones de composición de la tarjeta de bienvenida. */
export interface OpcionesTarjetaBienvenida {
  /** URL https del fondo (null = degradado de respaldo). */
  backgroundUrl: string | null;
  /** URL https del marco/círculo central (null/ausente = sin marco). */
  frameUrl: string | null;
  /** Texto superior (se sanea; vacío = sin texto). */
  topText: string;
  /** URL del avatar del miembro (null = sin capa de avatar). */
  avatarUrl: string | null;
}

/** Capas realmente compuestas (diagnóstico + pruebas). */
export interface CapasTarjetaBienvenida {
  fondo: boolean;
  avatar: boolean;
  marco: boolean;
  texto: boolean;
}

/** Resultado de componer la tarjeta (nunca lanza; PNG garantizado). */
export interface ResultadoTarjetaBienvenida {
  /** PNG 1024×512 listo para adjuntar en Discord. */
  buffer: Buffer;
  capas: CapasTarjetaBienvenida;
  /** true si alguna capa pidió su fallback (fondo/marco/avatar/texto). */
  usoFallback: boolean;
}

/** Escala `cover` centrada: llena el cuadro y recorta el excedente centrado. */
function ajustarComoCover(imagen: ImagenJimp, ancho: number, alto: number): void {
  const { width, height } = imagen;
  if (width === 0 || height === 0) return;
  const escala = Math.max(ancho / width, alto / height);
  const wNuevo = Math.max(ancho, Math.round(width * escala));
  const hNuevo = Math.max(alto, Math.round(height * escala));
  imagen.contain({ w: wNuevo, h: hNuevo });
  imagen.crop({
    x: Math.round((imagen.width - ancho) / 2),
    y: Math.round((imagen.height - alto) / 2),
    w: ancho,
    h: alto,
  });
}

/**
 * Pinta el fondo de respaldo: degradado vertical azul noche → púrpura oscuro
 * con un resplandor dorado suave alrededor del centro (detrás del avatar).
 * Se usa cuando no hay `backgroundUrl` o su descarga/decodificación falla.
 */
function pintarFondoRespaldo(lienzo: ImagenJimp): void {
  const { width, height, data } = lienzo.bitmap;
  const centroX = width / 2;
  const centroY = height / 2;
  const radioMax = Math.max(centroX, centroY);
  for (let y = 0; y < height; y += 1) {
    const t = height > 1 ? y / (height - 1) : 0;
    const rBase = 10 + Math.round(12 * t);
    const gBase = 14 + Math.round(4 * t);
    const bBase = 26 + Math.round(26 * t);
    for (let x = 0; x < width; x += 1) {
      const dist = Math.hypot(x - centroX, y - centroY) / radioMax;
      const halo = Math.max(0, 1 - dist * 1.6);
      const fuerza = halo * halo * 0.35;
      const i = (y * width + x) * 4;
      data[i] = Math.min(255, rBase + Math.round(200 * fuerza));
      data[i + 1] = Math.min(255, gBase + Math.round(170 * fuerza));
      data[i + 2] = Math.min(255, bBase + Math.round(110 * fuerza));
      data[i + 3] = 255;
    }
  }
}

/**
 * Dibuja el texto superior centrado con sombra negra (legible sobre cualquier
 * fondo). Prueba los tamaños de fuente de mayor a menor y se queda con el
 * primero que quepa en el ancho útil; como último recurso recorta con `...`.
 * Devuelve true si dibujó alguna capa de texto.
 */
async function dibujarTextoSuperior(lienzo: ImagenJimp, textoBruto: string): Promise<boolean> {
  const texto = sanearTextoBienvenida(textoBruto);
  if (!texto) return false;

  const anchoUtil = WELCOME_CARD_ANCHO - MARGEN_TEXTO_PX;
  for (const tamano of TAMANOS_FUENTE) {
    const fuentes = await obtenerParFuentes(tamano);
    let textoFinal = texto;
    let ancho = measureText(fuentes.blanca, textoFinal);

    if (ancho > anchoUtil) {
      if (tamano !== TAMANOS_FUENTE[TAMANOS_FUENTE.length - 1]) continue;
      // Último tamaño: recorta carácter a carácter hasta caber con `...`.
      while (textoFinal.length > 3 && measureText(fuentes.blanca, `${textoFinal}...`) > anchoUtil) {
        textoFinal = textoFinal.slice(0, -1);
      }
      textoFinal = `${textoFinal}...`;
      ancho = measureText(fuentes.blanca, textoFinal);
    }

    const x = Math.round((WELCOME_CARD_ANCHO - ancho) / 2);
    const y = 32;
    // Sombra negra desplazada + texto blanco encima.
    lienzo.print({ font: fuentes.negra, text: textoFinal, x: x + 3, y: y + 3 });
    lienzo.print({ font: fuentes.blanca, text: textoFinal, x, y });
    return true;
  }
  return false;
}

/**
 * Compone la tarjeta de bienvenida (PNG 1024×512) con fallback seguro por
 * capa: sin fondo → degradado de respaldo; avatar o marco que no se pueden
 * descargar → se omiten; texto vacío/ilegible → se omite. NUNCA lanza: el
 * peor caso es una tarjeta de respaldo con el texto superior.
 */
export async function componerTarjetaBienvenida(
  opciones: OpcionesTarjetaBienvenida,
): Promise<ResultadoTarjetaBienvenida> {
  const lienzo = new Jimp({ width: WELCOME_CARD_ANCHO, height: WELCOME_CARD_ALTO });
  const capas: CapasTarjetaBienvenida = { fondo: false, avatar: false, marco: false, texto: false };
  let usoFallback = false;

  // 1) Fondo: cover centrado o degradado de respaldo.
  try {
    const bufferFondo =
      opciones.backgroundUrl !== null
        ? await descargarImagenBienvenida(opciones.backgroundUrl)
        : null;
    if (bufferFondo !== null) {
      const fondo = await Jimp.read(bufferFondo);
      ajustarComoCover(fondo, WELCOME_CARD_ANCHO, WELCOME_CARD_ALTO);
      lienzo.blit({ src: fondo, x: 0, y: 0 });
      capas.fondo = true;
    }
  } catch (error) {
    logger.warn('No se pudo componer el fondo de la tarjeta de bienvenida', { error });
  }
  if (!capas.fondo) {
    pintarFondoRespaldo(lienzo);
    usoFallback = true;
  }

  // 2) Avatar del miembro: círculo 256 px centrado (fallar es tolerado).
  if (opciones.avatarUrl !== null) {
    try {
      const bufferAvatar = await descargarImagenBienvenida(opciones.avatarUrl);
      if (bufferAvatar !== null) {
        const avatar = await Jimp.read(bufferAvatar);
        ajustarComoCover(avatar, AVATAR_DIAMETRO, AVATAR_DIAMETRO);
        avatar.circle();
        lienzo.blit({
          src: avatar,
          x: Math.round((WELCOME_CARD_ANCHO - AVATAR_DIAMETRO) / 2),
          y: Math.round((WELCOME_CARD_ALTO - AVATAR_DIAMETRO) / 2),
        });
        capas.avatar = true;
      }
    } catch (error) {
      // Tolerancia explícita: la tarjeta continúa sin avatar.
      logger.warn('No se pudo descargar/componer el avatar de la bienvenida', { error });
    }
  }
  if (!capas.avatar) usoFallback = true;

  // 3) Marco/círculo central: escalado proporcional "fit" centrado, SIN
  //    deformar y SIN añadir letterbox (así se preserva la transparencia del
  //    PNG del marco; `contain` de jimp 2.x rellenaría los bordes con el
  //    color de fondo en vez de alpha, como documenta `stickerService`).
  if (opciones.frameUrl !== null) {
    try {
      const bufferMarco = await descargarImagenBienvenida(opciones.frameUrl);
      if (bufferMarco !== null) {
        const marco = await Jimp.read(bufferMarco);
        if (marco.width > 0 && marco.height > 0) {
          const escala = Math.min(WELCOME_CARD_ANCHO / marco.width, WELCOME_CARD_ALTO / marco.height);
          const wFinal = Math.max(1, Math.round(marco.width * escala));
          const hFinal = Math.max(1, Math.round(marco.height * escala));
          if (wFinal !== marco.width || hFinal !== marco.height) {
            marco.resize({ w: wFinal, h: hFinal });
          }
          lienzo.blit({
            src: marco,
            x: Math.round((WELCOME_CARD_ANCHO - marco.width) / 2),
            y: Math.round((WELCOME_CARD_ALTO - marco.height) / 2),
          });
          capas.marco = true;
        }
      }
    } catch (error) {
      logger.warn('No se pudo componer el marco de la tarjeta de bienvenida', { error });
    }
  }
  if (opciones.frameUrl !== null && !capas.marco) usoFallback = true;

  // 4) Texto superior quemado (siempre al último, legible sobre todo).
  try {
    capas.texto = await dibujarTextoSuperior(lienzo, opciones.topText);
  } catch (error) {
    logger.warn('No se pudo dibujar el texto superior de la bienvenida', { error });
  }
  if (!capas.texto && sanearTextoBienvenida(opciones.topText) !== '') usoFallback = true;

  const buffer = await lienzo.getBuffer('image/png');
  return { buffer, capas, usoFallback };
}