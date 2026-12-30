/**
 * Sección "Carga masiva" del panel de administración `/admin`: subida de
 * MÚLTIPLES stickers (PNG/JPEG/WebP/GIF ≤ 512 KB; el backend los normaliza a
 * PNG 320×320 centrado) y MÚLTIPLES sonidos del
 * soundboard (webm/ogg/mp3/wav/mp4/aac ≤ 512 KB) con nombres editables,
 * validación de formato/tamaño/decodificabilidad EN CLIENTE (antes de enviar,
 * para evitar timeouts en Render), preview 320×320 con el mismo encuadre de
 * la normalización (`contain` transparente / `cover` centrado), estado por
 * archivo y resumen del lote.
 *
 * Endpoints: `POST /api/admin/discord/stickers` y
 * `POST /api/admin/discord/soundboard-sounds` (protegidos por
 * DISCORD_ADMIN_IDS como el resto del panel).
 */

import { useCallback, useRef, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import type { AdminMediaResultado } from '../types';

/** Tamaño máximo por archivo (límite de la API de Discord). */
const MAX_BYTES = 512 * 1024;

/** Dimensión objetivo de los stickers normalizados (px). */
const STICKER_PX = 320;

/** Lado máximo aceptado en la fuente del sticker (px; coincide con el backend). */
const STICKER_MAX_LADO = 4096;

/** MIMES de imagen aceptados como fuente de stickers (el backend normaliza a PNG). */
const MIMES_IMAGEN_VALIDOS = ['image/png', 'image/apng', 'image/jpeg', 'image/webp', 'image/gif'];

/** Modo de encuadre de la normalización 320×320 del backend. */
type ModoSticker = 'contain' | 'cover';

/** Máximo de archivos por lote (coincide con el backend). */
const LOTE_MAX = 10;

/** MIMES de audio aceptados por el soundboard. */
const MIMES_AUDIO = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/aac',
]);

/** Estado de envío de un archivo del lote. */
type EstadoEnvio = 'pendiente' | 'subiendo' | 'creado' | 'error';

/** Sticker pendiente en el formulario. */
interface StickerPendiente {
  idLocal: string;
  nombreArchivo: string;
  nombre: string;
  descripcion: string;
  tags: string;
  dataUrl: string;
  bytes: number;
  ancho?: number;
  alto?: number;
  errorValidacion?: string;
  /** Aviso informativo no bloqueante (p. ej. la fuente se ampliará). */
  aviso?: string;
  estado: EstadoEnvio;
  motivo?: string;
}

/** Sonido pendiente en el formulario. */
interface SonidoPendiente {
  idLocal: string;
  nombreArchivo: string;
  nombre: string;
  emoji: string;
  dataUrl: string;
  bytes: number;
  errorValidacion?: string;
  estado: EstadoEnvio;
  motivo?: string;
}

/** Lee un archivo como data URL base64. */
function leerComoDataUrl(archivo: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const lector = new FileReader();
    lector.onload = () => resolve(typeof lector.result === 'string' ? lector.result : '');
    lector.onerror = () => reject(new Error('No se pudo leer el archivo.'));
    lector.readAsDataURL(archivo);
  });
}

/** Dimensiones de una imagen a partir de su data URL (para validar 320×320). */
function dimensionesDeDataUrl(dataUrl: string): Promise<{ ancho: number; alto: number }> {
  return new Promise((resolve, reject) => {
    const imagen = new Image();
    imagen.onload = () => resolve({ ancho: imagen.naturalWidth, alto: imagen.naturalHeight });
    imagen.onerror = () => reject(new Error('La imagen no se pudo decodificar.'));
    imagen.src = dataUrl;
  });
}

/** Nombre base de un archivo (sin extensión) para el nombre editable. */
function nombreBaseDeArchivo(nombreArchivo: string): string {
  return nombreArchivo.replace(/\.[a-z0-9]+$/i, '').slice(0, 100);
}

/** Contador determinista para ids locales. */
let siguienteIdLocal = 0;
function nuevoIdLocal(): string {
  siguienteIdLocal += 1;
  return `local-${siguienteIdLocal}`;
}

/** Chip de estado por archivo. */
function ChipEstado({ estado, motivo }: { estado: EstadoEnvio; motivo?: string }) {
  if (estado === 'pendiente') return null;
  const estilos: Record<Exclude<EstadoEnvio, 'pendiente'>, string> = {
    subiendo: 'border-hextech/50 text-hextech-bright',
    creado: 'border-green-500/50 text-green-400',
    error: 'border-red-500/50 text-red-300',
  };
  const etiquetas: Record<Exclude<EstadoEnvio, 'pendiente'>, string> = {
    subiendo: '⏳ Subiendo…',
    creado: '✅ Creado',
    error: `❌ Error${motivo ? `: ${motivo}` : ''}`,
  };
  return (
    <span className={`rounded border px-2 py-0.5 text-[10px] ${estilos[estado]}`}>
      {etiquetas[estado]}
    </span>
  );
}

export default function AdminCargaMasiva() {
  const [stickers, setStickers] = useState<StickerPendiente[]>([]);
  const [modoSticker, setModoSticker] = useState<ModoSticker>('contain');
  const [sonidos, setSonidos] = useState<SonidoPendiente[]>([]);
  const [cargandoLote, setCargandoLote] = useState<'stickers' | 'sonidos' | null>(null);
  const [resumenStickers, setResumenStickers] = useState<string | null>(null);
  const [resumenSonidos, setResumenSonidos] = useState<string | null>(null);
  const inputStickersRef = useRef<HTMLInputElement | null>(null);
  const inputSonidosRef = useRef<HTMLInputElement | null>(null);

  // ── Stickers: carga + validación en cliente ──
  const agregarStickers = useCallback(async (archivos: FileList | null) => {
    if (!archivos || archivos.length === 0) return;
    setResumenStickers(null);
    const nuevos: StickerPendiente[] = [];
    for (const archivo of Array.from(archivos).slice(0, LOTE_MAX)) {
      const nombreArchivo = archivo.name;
      let dataUrl = '';
      let errorValidacion: string | undefined;
      let ancho: number | undefined;
      let alto: number | undefined;
      let aviso: string | undefined;
      try {
        if (archivo.size > MAX_BYTES) {
          errorValidacion = `Supera el límite de 512 KB (${Math.round(archivo.size / 1024)} KB).`;
        } else if (archivo.type && !MIMES_IMAGEN_VALIDOS.includes(archivo.type)) {
          errorValidacion = `Formato no soportado (${archivo.type}): usa PNG, JPEG, WebP o GIF.`;
        } else {
          dataUrl = await leerComoDataUrl(archivo);
          if (!errorValidacion) {
            const dimensiones = await dimensionesDeDataUrl(dataUrl);
            ancho = dimensiones.ancho;
            alto = dimensiones.alto;
            if (ancho > STICKER_MAX_LADO || alto > STICKER_MAX_LADO) {
              errorValidacion = `Máximo ${STICKER_MAX_LADO} px por lado (midió ${ancho}×${alto}).`;
            } else if (ancho < STICKER_PX || alto < STICKER_PX) {
              aviso = `Fuente menor a ${STICKER_PX}×${STICKER_PX}: se ampliará (puede perder nitidez).`;
            }
          }
        }
      } catch (error) {
        errorValidacion = error instanceof Error ? error.message : 'Archivo ilegible.';
      }
      nuevos.push({
        idLocal: nuevoIdLocal(),
        nombreArchivo,
        nombre: nombreBaseDeArchivo(nombreArchivo),
        descripcion: nombreBaseDeArchivo(nombreArchivo),
        tags: '',
        dataUrl,
        bytes: archivo.size,
        ancho,
        alto,
        errorValidacion,
        aviso,
        estado: 'pendiente',
      });
    }
    setStickers((actuales) => [...actuales, ...nuevos].slice(0, LOTE_MAX));
  }, []);

  const actualizarSticker = useCallback((idLocal: string, cambios: Partial<StickerPendiente>) => {
    setStickers((actuales) =>
      actuales.map((sticker) =>
        sticker.idLocal === idLocal ? { ...sticker, ...cambios } : sticker,
      ),
    );
  }, []);

  const quitarSticker = useCallback((idLocal: string) => {
    setStickers((actuales) => actuales.filter((sticker) => sticker.idLocal !== idLocal));
  }, []);

  const subirStickers = useCallback(async () => {
    setResumenStickers(null);
    const validos = stickers.filter(
      (sticker) => !sticker.errorValidacion && sticker.dataUrl && sticker.nombre.trim(),
    );
    if (validos.length === 0) {
      setResumenStickers('No hay stickers válidos para subir (revisa formato 320×320, ≤ 512 KB, nombre y emoji).');
      return;
    }
    setCargandoLote('stickers');
    setStickers((actuales) =>
      actuales.map((sticker) =>
        validos.includes(sticker) ? { ...sticker, estado: 'subiendo', motivo: undefined } : sticker,
      ),
    );
    try {
      const respuesta = await api.adminStickers(
        validos.map((sticker) => ({
          nombre: sticker.nombre.trim(),
          nombreArchivo: sticker.nombreArchivo,
          imageDataUrl: sticker.dataUrl,
          descripcion: sticker.descripcion.trim(),
          tags: sticker.tags.trim(),
          modo: modoSticker,
        })),
      );
      // Los resultados llegan en el MISMO orden que los archivos válidos.
      const porIdLocal = new Map<string, AdminMediaResultado>();
      validos.forEach((sticker, indice) => {
        const resultado = respuesta.resultados[indice];
        if (resultado) porIdLocal.set(sticker.idLocal, resultado);
      });
      setStickers((actuales) =>
        actuales.map((sticker) => {
          const resultado = porIdLocal.get(sticker.idLocal);
          if (!resultado) return sticker;
          return {
            ...sticker,
            estado: resultado.estado,
            motivo: resultado.motivo,
          };
        }),
      );
      setResumenStickers(
        `Lote procesado: ${respuesta.resumen.creados} creados, ${respuesta.resumen.errores} con error de ${respuesta.resumen.total} archivos.`,
      );
    } catch (error) {
      setResumenStickers(apiErrorMessage(error, 'El lote de stickers falló.'));
      setStickers((actuales) =>
        actuales.map((sticker) =>
          sticker.estado === 'subiendo' ? { ...sticker, estado: 'error', motivo: 'Fallo del lote.' } : sticker,
        ),
      );
    } finally {
      setCargandoLote(null);
    }
  }, [stickers, modoSticker]);

  // ── Sonidos: carga + validación en cliente ──
  const agregarSonidos = useCallback(async (archivos: FileList | null) => {
    if (!archivos || archivos.length === 0) return;
    setResumenSonidos(null);
    const nuevos: SonidoPendiente[] = [];
    for (const archivo of Array.from(archivos).slice(0, LOTE_MAX)) {
      let dataUrl = '';
      let errorValidacion: string | undefined;
      try {
        if (archivo.size > MAX_BYTES) {
          errorValidacion = `Supera el límite de 512 KB (${Math.round(archivo.size / 1024)} KB).`;
        } else if (archivo.type && !MIMES_AUDIO.has(archivo.type)) {
          errorValidacion = `Formato no soportado (${archivo.type}): usa webm, ogg, mp3, wav, mp4 o aac.`;
        } else {
          dataUrl = await leerComoDataUrl(archivo);
        }
      } catch (error) {
        errorValidacion = error instanceof Error ? error.message : 'Archivo ilegible.';
      }
      nuevos.push({
        idLocal: nuevoIdLocal(),
        nombreArchivo: archivo.name,
        nombre: nombreBaseDeArchivo(archivo.name),
        emoji: '',
        dataUrl,
        bytes: archivo.size,
        errorValidacion,
        estado: 'pendiente',
      });
    }
    setSonidos((actuales) => [...actuales, ...nuevos].slice(0, LOTE_MAX));
  }, []);

  const actualizarSonido = useCallback((idLocal: string, cambios: Partial<SonidoPendiente>) => {
    setSonidos((actuales) =>
      actuales.map((sonido) => (sonido.idLocal === idLocal ? { ...sonido, ...cambios } : sonido)),
    );
  }, []);

  const quitarSonido = useCallback((idLocal: string) => {
    setSonidos((actuales) => actuales.filter((sonido) => sonido.idLocal !== idLocal));
  }, []);

  const subirSonidos = useCallback(async () => {
    setResumenSonidos(null);
    const validos = sonidos.filter(
      (sonido) => !sonido.errorValidacion && sonido.dataUrl && sonido.nombre.trim(),
    );
    if (validos.length === 0) {
      setResumenSonidos('No hay sonidos válidos para subir (revisa formato de audio y ≤ 512 KB).');
      return;
    }
    setCargandoLote('sonidos');
    setSonidos((actuales) =>
      actuales.map((sonido) =>
        validos.includes(sonido) ? { ...sonido, estado: 'subiendo', motivo: undefined } : sonido,
      ),
    );
    try {
      const respuesta = await api.adminSoundboardSounds(
        validos.map((sonido) => ({
          nombre: sonido.nombre.trim(),
          nombreArchivo: sonido.nombreArchivo,
          audioDataUrl: sonido.dataUrl,
          ...(sonido.emoji.trim() ? { emoji: sonido.emoji.trim() } : {}),
        })),
      );
      const porIdLocal = new Map<string, AdminMediaResultado>();
      validos.forEach((sonido, indice) => {
        const resultado = respuesta.resultados[indice];
        if (resultado) porIdLocal.set(sonido.idLocal, resultado);
      });
      setSonidos((actuales) =>
        actuales.map((sonido) => {
          const resultado = porIdLocal.get(sonido.idLocal);
          if (!resultado) return sonido;
          return { ...sonido, estado: resultado.estado, motivo: resultado.motivo };
        }),
      );
      setResumenSonidos(
        `Lote procesado: ${respuesta.resumen.creados} creados, ${respuesta.resumen.errores} con error de ${respuesta.resumen.total} archivos.`,
      );
    } catch (error) {
      setResumenSonidos(apiErrorMessage(error, 'El lote de sonidos falló.'));
      setSonidos((actuales) =>
        actuales.map((sonido) =>
          sonido.estado === 'subiendo' ? { ...sonido, estado: 'error', motivo: 'Fallo del lote.' } : sonido,
        ),
      );
    } finally {
      setCargandoLote(null);
    }
  }, [sonidos]);

  const stickersValidos = stickers.filter((sticker) => !sticker.errorValidacion).length;
  const sonidosValidos = sonidos.filter((sonido) => !sonido.errorValidacion).length;

  return (
    <section className="panel">
      <div className="panel-header">
        <h2 className="font-display text-lg tracking-widest text-gold-light">
          4 · CARGA MASIVA DE STICKERS Y SONIDOS
        </h2>
        <p className="mt-1 text-xs text-mist">
          Stickers PNG/APNG de exactamente {STICKER_PX}×{STICKER_PX} px (≤ 512 KB) y sonidos
          webm/ogg/mp3/wav/mp4/aac (≤ 512 KB). Máximo {LOTE_MAX} archivos por lote; la validación
          de formato, dimensiones y tamaño ocurre en tu navegador antes de enviar.
        </p>
      </div>

      <div className="grid gap-8 p-5 lg:grid-cols-2">
        {/* ── Stickers ── */}
        <div className="space-y-3">
          <h3 className="font-display text-sm tracking-wider text-gold-light">🎨 Stickers del servidor</h3>
          {/* Modo de encuadre de la normalización 320×320 (backend). */}
          <div className="flex flex-wrap items-center gap-2 text-xs" role="radiogroup" aria-label="Encuadre 320×320">
            <span className="text-mist">Encuadre 320×320:</span>
            <button
              type="button"
              role="radio"
              aria-checked={modoSticker === 'contain'}
              onClick={() => setModoSticker('contain')}
              className={`rounded border px-3 py-1 transition ${
                modoSticker === 'contain'
                  ? 'border-hextech bg-hextech/15 text-hextech-bright'
                  : 'border-gold-dark/50 text-parchment-dim hover:border-gold hover:text-gold-light'
              }`}
            >
              Contain (transparente)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={modoSticker === 'cover'}
              onClick={() => setModoSticker('cover')}
              className={`rounded border px-3 py-1 transition ${
                modoSticker === 'cover'
                  ? 'border-hextech bg-hextech/15 text-hextech-bright'
                  : 'border-gold-dark/50 text-parchment-dim hover:border-gold hover:text-gold-light'
              }`}
            >
              Cover (centrado)
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="btn-ghost cursor-pointer text-xs">
              📁 Seleccionar PNG/APNG
              <input
                ref={inputStickersRef}
                type="file"
                accept="image/png,image/apng,.png,.apng"
                multiple
                className="hidden"
                onChange={(event) => {
                  void agregarStickers(event.target.files);
                  event.target.value = '';
                }}
              />
            </label>
            <button
              type="button"
              className="btn-gold text-xs"
              disabled={cargandoLote !== null || stickersValidos === 0}
              onClick={() => void subirStickers()}
            >
              {cargandoLote === 'stickers' ? 'Subiendo…' : `Subir ${stickersValidos} sticker${stickersValidos === 1 ? '' : 's'}`}
            </button>
            {stickers.length > 0 && (
              <button
                type="button"
                className="btn-ghost text-xs"
                disabled={cargandoLote !== null}
                onClick={() => setStickers([])}
              >
                Limpiar
              </button>
            )}
          </div>
          {resumenStickers && <p className="text-xs text-hextech-bright" role="status">{resumenStickers}</p>}
          {stickers.map((sticker) => (
            <div key={sticker.idLocal} className="rounded border border-gold-dark/40 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="truncate text-[11px] text-mist" title={sticker.nombreArchivo}>
                  {sticker.nombreArchivo} · {Math.round(sticker.bytes / 1024)} KB
                  {sticker.ancho && sticker.alto ? ` · ${sticker.ancho}×${sticker.alto} px` : ''}
                </span>
                <span className="flex items-center gap-2">
                  <ChipEstado estado={sticker.estado} motivo={sticker.motivo} />
                  <button
                    type="button"
                    className="text-red-300 transition hover:text-red-200"
                    onClick={() => quitarSticker(sticker.idLocal)}
                    aria-label={`Quitar ${sticker.nombreArchivo}`}
                  >
                    ✕
                  </button>
                </span>
              </div>
              {sticker.errorValidacion ? (
                <p className="text-xs text-red-300">⚠️ {sticker.errorValidacion}</p>
              ) : (
                <div className="flex flex-wrap items-start gap-3">
                  {/* Vista previa 320×320 con el MISMO encuadre de la
                      normalización: contain = lienzo transparente (damero) y
                      object-contain centrado; cover = object-cover centrado. */}
                  <div
                    className="h-[320px] w-[320px] shrink-0 overflow-hidden rounded border border-gold-dark/40"
                    style={
                      modoSticker === 'contain'
                        ? {
                            backgroundImage:
                              'repeating-conic-gradient(#141b2d 0% 25%, #0b1120 0% 50%)',
                            backgroundSize: '24px 24px',
                          }
                        : undefined
                    }
                    title={`Vista previa 320×320 (${modoSticker})`}
                  >
                    <img
                      src={sticker.dataUrl}
                      alt={`Vista previa ${sticker.nombre} (${sticker.ancho ?? '?'}×${sticker.alto ?? '?'} px)`}
                      className={`h-full w-full ${
                        modoSticker === 'contain' ? 'object-contain' : 'object-cover object-center'
                      }`}
                    />
                  </div>
                  <div className="grid min-w-[220px] flex-1 gap-2">
                    <input
                      className="input-rift"
                      maxLength={100}
                      placeholder="Nombre del sticker"
                      value={sticker.nombre}
                      onChange={(event) => actualizarSticker(sticker.idLocal, { nombre: event.target.value })}
                      aria-label={`Nombre del sticker ${sticker.nombreArchivo}`}
                    />
                    <div className="flex items-center gap-2">
                      <input
                        className="input-rift flex-1"
                        maxLength={100}
                        placeholder="Descripción (2-100 caracteres)"
                        value={sticker.descripcion}
                        onChange={(event) =>
                          actualizarSticker(sticker.idLocal, { descripcion: event.target.value })
                        }
                        aria-label={`Descripción del sticker ${sticker.nombreArchivo}`}
                      />
                      <input
                        className="input-rift w-16 text-center"
                        maxLength={8}
                        placeholder="🎉"
                        title="Emoji del sticker (tags)"
                        value={sticker.tags}
                        onChange={(event) => actualizarSticker(sticker.idLocal, { tags: event.target.value })}
                        aria-label={`Emoji del sticker ${sticker.nombreArchivo}`}
                      />
                    </div>
                    {sticker.aviso && (
                      <p className="text-[11px] text-gold">ℹ️ {sticker.aviso}</p>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>

        {/* ── Sonidos del soundboard ── */}
        <div className="space-y-3">
          <h3 className="font-display text-sm tracking-wider text-gold-light">🔊 Sonidos del soundboard</h3>
          <div className="flex flex-wrap items-center gap-3">
            <label className="btn-ghost cursor-pointer text-xs">
              📁 Seleccionar audios
              <input
                ref={inputSonidosRef}
                type="file"
                accept="audio/webm,audio/ogg,audio/mpeg,audio/mp3,audio/wav,audio/x-wav,audio/mp4,audio/aac,.webm,.ogg,.mp3,.wav,.m4a,.aac"
                multiple
                className="hidden"
                onChange={(event) => {
                  void agregarSonidos(event.target.files);
                  event.target.value = '';
                }}
              />
            </label>
            <button
              type="button"
              className="btn-gold text-xs"
              disabled={cargandoLote !== null || sonidosValidos === 0}
              onClick={() => void subirSonidos()}
            >
              {cargandoLote === 'sonidos' ? 'Subiendo…' : `Subir ${sonidosValidos} sonido${sonidosValidos === 1 ? '' : 's'}`}
            </button>
            {sonidos.length > 0 && (
              <button
                type="button"
                className="btn-ghost text-xs"
                disabled={cargandoLote !== null}
                onClick={() => setSonidos([])}
              >
                Limpiar
              </button>
            )}
          </div>
          {resumenSonidos && <p className="text-xs text-hextech-bright" role="status">{resumenSonidos}</p>}
          {sonidos.map((sonido) => (
            <div key={sonido.idLocal} className="rounded border border-gold-dark/40 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="truncate text-[11px] text-mist" title={sonido.nombreArchivo}>
                  {sonido.nombreArchivo} · {Math.round(sonido.bytes / 1024)} KB
                </span>
                <span className="flex items-center gap-2">
                  <ChipEstado estado={sonido.estado} motivo={sonido.motivo} />
                  <button
                    type="button"
                    className="text-red-300 transition hover:text-red-200"
                    onClick={() => quitarSonido(sonido.idLocal)}
                    aria-label={`Quitar ${sonido.nombreArchivo}`}
                  >
                    ✕
                  </button>
                </span>
              </div>
              {sonido.errorValidacion ? (
                <p className="text-xs text-red-300">⚠️ {sonido.errorValidacion}</p>
              ) : (
                <div className="flex items-center gap-2">
                  <input
                    className="input-rift flex-1"
                    maxLength={100}
                    placeholder="Nombre del sonido"
                    value={sonido.nombre}
                    onChange={(event) => actualizarSonido(sonido.idLocal, { nombre: event.target.value })}
                    aria-label={`Nombre del sonido ${sonido.nombreArchivo}`}
                  />
                  <input
                    className="input-rift w-16 text-center"
                    maxLength={8}
                    placeholder="🔊"
                    title="Emoji del sonido (opcional)"
                    value={sonido.emoji}
                    onChange={(event) => actualizarSonido(sonido.idLocal, { emoji: event.target.value })}
                    aria-label={`Emoji del sonido ${sonido.nombreArchivo}`}
                  />
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
