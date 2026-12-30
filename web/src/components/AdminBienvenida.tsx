/**
 * Sección "Tarjeta de bienvenida" del panel de administración `/admin`:
 * configurador de la tarjeta que el bot compone y publica en el canal de
 * bienvenida cuando entra un miembro (`guildMemberAdd`).
 *
 * Permite:
 * - Activar/desactivar la tarjeta (desactivada = embed clásico de siempre).
 * - Subir el **fondo** (archivo ≤ 8 MB → Cloudinary `ligoleyen/welcome`, o URL
 *   https manual). Sin fondo el compositor usa un degradado de respaldo.
 * - Subir el **marco/círculo central** (opcional; PNG con alpha recomendado).
 * - Editar el **texto superior** (default `BIENVENIDO A LIGOLEYEN`, ≤ 60).
 * - Vista previa en vivo con un avatar de ejemplo y el mismo encuadre del
 *   compositor (fondo cover, avatar círculo centrado, marco contain, texto).
 * - **Guardar** la configuración y **probar** publicando una muestra real en el
 *   canal de bienvenida (nunca pinguea a nadie: `allowedMentions: { parse: [] }`).
 *
 * Endpoints: `GET/POST /api/admin/discord/welcome` y
 * `POST /api/admin/discord/welcome/test` (protegidos por DISCORD_ADMIN_IDS).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import type { AdminWelcomeConfig } from '../types';

/** Texto superior por defecto (coincide con el backend). */
const TOP_TEXT_DEFAULT = 'BIENVENIDO A LIGOLEYEN';
/** Límite del texto superior (coincide con el backend). */
const TOP_TEXT_MAX = 60;
/** Tamaño máximo por imagen (8 MB, coincide con el backend). */
const MAX_BYTES = 8 * 1024 * 1024;
/** MIMES de imagen aceptados como fuente (el backend los valida de nuevo). */
const MIMES_IMAGEN_VALIDOS = ['image/png', 'image/apng', 'image/jpeg', 'image/webp', 'image/gif'];

/**
 * Avatar de ejemplo para la vista previa: SVG inline (sin red) con el estilo
 * de marca, para ilustrar el círculo central sin depender de un miembro real.
 */
const AVATAR_EJEMPLO = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">' +
    '<circle cx="64" cy="64" r="64" fill="#C8AA6E"/>' +
    '<circle cx="64" cy="50" r="22" fill="#0A0E1A"/>' +
    '<path d="M22 116c7-27 24-40 42-40s35 13 42 40z" fill="#0A0E1A"/>' +
    '</svg>',
)}`;

/** Estado del formulario de la tarjeta de bienvenida. */
interface FormBienvenida {
  enabled: boolean;
  topText: string;
  /** URL manual del fondo (texto editable; '' = sin fondo). */
  fondoManualUrl: string;
  /** URL manual del marco (texto editable; '' = sin marco). */
  marcoManualUrl: string;
}

const FORM_VACIO: FormBienvenida = {
  enabled: false,
  topText: TOP_TEXT_DEFAULT,
  fondoManualUrl: '',
  marcoManualUrl: '',
};

function configAForm(config: AdminWelcomeConfig): FormBienvenida {
  return {
    enabled: config.enabled,
    topText: config.topText || TOP_TEXT_DEFAULT,
    fondoManualUrl: config.backgroundUrl ?? '',
    marcoManualUrl: config.frameUrl ?? '',
  };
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

/** Aviso uniforme de la sección (verde = ok, rojo = error). */
interface Aviso {
  tipo: 'ok' | 'error';
  texto: string;
}

/**
 * Valida y convierte un archivo de imagen en data URL; lanza con el motivo si
 * supera tamaño o no es un MIME de imagen aceptado.
 */
async function archivoADataUrl(archivo: File): Promise<string> {
  if (archivo.size > MAX_BYTES) {
    throw new Error(`Supera el límite de 8 MB (${Math.round(archivo.size / 1024)} KB).`);
  }
  if (archivo.type && !MIMES_IMAGEN_VALIDOS.includes(archivo.type)) {
    throw new Error(`Formato no soportado (${archivo.type}): usa PNG, JPEG, WebP o GIF.`);
  }
  return leerComoDataUrl(archivo);
}

/** Bloque de subida/URL para una imagen (fondo o marco). */
function CampoImagen({
  etiqueta,
  ayuda,
  manualUrl,
  subida,
  onCambiarManualUrl,
  onSubida,
  onQuitarSubida,
  deshabilitado,
}: {
  etiqueta: string;
  ayuda: string;
  manualUrl: string;
  subida: string | null;
  onCambiarManualUrl: (valor: string) => void;
  onSubida: (dataUrl: string) => void;
  onQuitarSubida: () => void;
  deshabilitado: boolean;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState<string | null>(null);

  const manejarArchivo = useCallback(
    async (archivo: File | null) => {
      setError(null);
      if (!archivo) return;
      try {
        onSubida(await archivoADataUrl(archivo));
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Archivo ilegible.');
      }
    },
    [onSubida],
  );

  return (
    <div className="rounded border border-gold-dark/30 p-3">
      <span className="mb-1 block text-xs tracking-wider text-mist">{etiqueta}</span>
      <input
        className="input-rift"
        placeholder="https://cdn.ejemplo.com/imagen.png"
        value={manualUrl}
        onChange={(event) => onCambiarManualUrl(event.target.value)}
        disabled={deshabilitado}
        aria-label={`URL de ${etiqueta}`}
      />
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <label className={`btn-ghost text-xs ${deshabilitado ? 'pointer-events-none opacity-50' : 'cursor-pointer'}`}>
          📁 Subir archivo
          <input
            ref={inputRef}
            type="file"
            accept="image/png,image/apng,image/jpeg,image/webp,image/gif"
            className="hidden"
            disabled={deshabilitado}
            onChange={(event) => {
              void manejarArchivo(event.target.files?.[0] ?? null);
              event.target.value = '';
            }}
          />
        </label>
        {subida !== null ? (
          <span className="flex items-center gap-2 text-xs text-hextech-bright">
            <img src={subida} alt="Miniatura de la subida" className="h-8 w-8 rounded object-cover" />
            Archivo listo (se subirá al guardar)
            <button
              type="button"
              className="text-red-300 hover:text-red-200"
              onClick={onQuitarSubida}
              aria-label={`Quitar archivo de ${etiqueta}`}
            >
              ✕ quitar
            </button>
          </span>
        ) : (
          <span className="text-[11px] text-mist">
            {manualUrl.trim() ? 'Usando la URL escrita arriba.' : 'Sin imagen (se usará el respaldo).'}
          </span>
        )}
      </div>
      {error && <p className="mt-1 text-xs text-red-300">⚠️ {error}</p>}
      <p className="mt-1 text-[11px] text-mist">{ayuda}</p>
    </div>
  );
}

export default function AdminBienvenida() {
  const [config, setConfig] = useState<AdminWelcomeConfig | null>(null);
  const [cloudinaryConfigured, setCloudinaryConfigured] = useState(true);
  const [cargando, setCargando] = useState(true);
  const [form, setForm] = useState<FormBienvenida>(FORM_VACIO);
  const [fondoSubida, setFondoSubida] = useState<string | null>(null);
  const [marcoSubida, setMarcoSubida] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const [probando, setProbando] = useState(false);
  const [aviso, setAviso] = useState<Aviso | null>(null);

  const cargarConfig = useCallback(async () => {
    setCargando(true);
    try {
      const respuesta = await api.adminWelcomeGet();
      setConfig(respuesta.config);
      setCloudinaryConfigured(respuesta.cloudinaryConfigured);
      setForm(configAForm(respuesta.config));
    } catch (error) {
      setAviso({
        tipo: 'error',
        texto: apiErrorMessage(error, 'No se pudo cargar la configuración de bienvenida.'),
      });
    } finally {
      setCargando(false);
    }
  }, []);

  useEffect(() => {
    void cargarConfig();
  }, [cargarConfig]);

  const cambiarCampo = useCallback(<K extends keyof FormBienvenida>(campo: K, valor: FormBienvenida[K]) => {
    setForm((actual) => ({ ...actual, [campo]: valor }));
  }, []);

  /** Body del guardado/prueba: la subida tiene prioridad sobre la URL manual. */
  const construirBody = useCallback(() => {
    return {
      enabled: form.enabled,
      topText: form.topText.trim(),
      ...(fondoSubida !== null
        ? { backgroundDataUrl: fondoSubida }
        : { backgroundUrl: form.fondoManualUrl.trim() }),
      ...(marcoSubida !== null
        ? { frameDataUrl: marcoSubida }
        : { frameUrl: form.marcoManualUrl.trim() }),
    };
  }, [form, fondoSubida, marcoSubida]);

  /** Fuente de imagen para la vista previa: subida > URL manual > null. */
  const fondoPreview = useMemo(() => fondoSubida ?? (form.fondoManualUrl.trim() || null), [fondoSubida, form.fondoManualUrl]);
  const marcoPreview = useMemo(() => marcoSubida ?? (form.marcoManualUrl.trim() || null), [marcoSubida, form.marcoManualUrl]);
  const topTextPreview = useMemo(() => {
    const texto = form.topText.trim();
    return texto || TOP_TEXT_DEFAULT;
  }, [form.topText]);

  const guardar = useCallback(async () => {
    setAviso(null);
    setGuardando(true);
    try {
      const respuesta = await api.adminWelcomeSave(construirBody());
      setConfig(respuesta.config);
      setForm(configAForm(respuesta.config));
      setFondoSubida(null);
      setMarcoSubida(null);
      setAviso({
        tipo: 'ok',
        texto: respuesta.config.enabled
          ? '✅ Tarjeta de bienvenida activada y guardada. Los próximos miembros recibirán la tarjeta compuesta.'
          : '✅ Configuración guardada (tarjeta desactivada: se usará el embed clásico).',
      });
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudo guardar la configuración.') });
    } finally {
      setGuardando(false);
    }
  }, [construirBody]);

  /** Prueba: guarda los cambios actuales y publica una muestra en el canal. */
  const probar = useCallback(async () => {
    setAviso(null);
    setProbando(true);
    try {
      const respuesta = await api.adminWelcomeTest(construirBody());
      setConfig(respuesta.config);
      setForm(configAForm(respuesta.config));
      setFondoSubida(null);
      setMarcoSubida(null);
      const capas = respuesta.capas;
      const detalle = [
        capas.fondo ? 'fondo' : 'fondo de respaldo',
        capas.avatar ? 'avatar' : 'sin avatar',
        capas.marco ? 'marco' : 'sin marco',
        capas.texto ? 'texto' : 'sin texto',
      ].join(' · ');
      setAviso({
        tipo: 'ok',
        texto: `🧪 Muestra publicada en #${respuesta.channelName}${
          respuesta.usoFallback ? ' (alguna capa usó su respaldo)' : ''
        }. Capas: ${detalle}.`,
      });
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudo publicar la prueba.') });
    } finally {
      setProbando(false);
    }
  }, [construirBody]);

  if (cargando) {
    return (
      <section className="panel">
        <div className="panel-header">
          <h2 className="font-display text-lg tracking-widest text-gold-light">
            5 · TARJETA DE BIENVENIDA
          </h2>
        </div>
        <p className="p-5 text-sm text-mist">Cargando configuración…</p>
      </section>
    );
  }

  const ocupado = guardando || probando;

  return (
    <section className="panel">
      <div className="panel-header">
        <h2 className="font-display text-lg tracking-widest text-gold-light">
          5 · TARJETA DE BIENVENIDA
        </h2>
        <p className="mt-1 text-xs text-mist">
          Configura la imagen que el bot compone y publica en el canal de bienvenida cuando entra un
          miembro (fondo + avatar + marco + texto superior). Desactivada, se mantiene el embed
          clásico de siempre. Las imágenes se hospedan en Cloudinary{' '}
          <code className="text-hextech-bright">ligoleyen/welcome</code> o por URL https.
        </p>
      </div>

      <div className="grid gap-6 p-5 lg:grid-cols-2">
        {/* Columna izquierda: formulario */}
        <div className="space-y-4">
          {!cloudinaryConfigured && (
            <div className="rounded border border-gold-dark/40 bg-gold-dark/10 px-4 py-2 text-xs text-gold">
              ⚠️ Cloudinary no está configurado (falta <code>CLOUDINARY_*</code>): la subida de
              archivos fallará al guardar. Puedes pegar URLs https directamente, o configura las
              credenciales en el entorno para habilitar la subida.
            </div>
          )}

          <label className="flex items-center gap-3 rounded border border-gold-dark/40 p-3 text-sm">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(event) => cambiarCampo('enabled', event.target.checked)}
              disabled={ocupado}
              className="h-4 w-4"
            />
            <span className="text-parchment">
              Tarjeta de bienvenida <strong>activada</strong>{' '}
              <span className="text-mist">(desactivada = embed clásico de siempre)</span>
            </span>
          </label>

          <div>
            <label className="mb-1 block text-xs tracking-wider text-mist" htmlFor="bienvenida-toptext">
              Texto superior
            </label>
            <input
              id="bienvenida-toptext"
              className="input-rift"
              maxLength={TOP_TEXT_MAX}
              placeholder={TOP_TEXT_DEFAULT}
              value={form.topText}
              onChange={(event) => cambiarCampo('topText', event.target.value)}
              disabled={ocupado}
            />
            <p className="mt-1 text-[11px] text-mist">
              Se quema en la parte superior de la tarjeta (máx. {TOP_TEXT_MAX} caracteres; se muestra
              en mayúsculas). Vacío = <code>{TOP_TEXT_DEFAULT}</code>.
            </p>
          </div>

          <CampoImagen
            etiqueta="Fondo de la tarjeta"
            ayuda="Imagen de fondo (cover centrado). Sin ella se usa un degradado azul/púrpura de respaldo. PNG/JPEG/WebP/GIF ≤ 8 MB."
            manualUrl={form.fondoManualUrl}
            subida={fondoSubida}
            onCambiarManualUrl={(valor) => cambiarCampo('fondoManualUrl', valor)}
            onSubida={setFondoSubida}
            onQuitarSubida={() => setFondoSubida(null)}
            deshabilitado={ocupado}
          />

          <CampoImagen
            etiqueta="Marco / círculo central (opcional)"
            ayuda="Superposición con el avatar (PNG con alpha recomendado). Se centra sin deformar. PNG/JPEG/WebP/GIF ≤ 8 MB."
            manualUrl={form.marcoManualUrl}
            subida={marcoSubida}
            onCambiarManualUrl={(valor) => cambiarCampo('marcoManualUrl', valor)}
            onSubida={setMarcoSubida}
            onQuitarSubida={() => setMarcoSubida(null)}
            deshabilitado={ocupado}
          />

          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="btn-gold" onClick={() => void guardar()} disabled={ocupado}>
              {guardando ? 'Guardando…' : '💾 Guardar configuración'}
            </button>
            <button
              type="button"
              className="btn-hextech"
              onClick={() => void probar()}
              disabled={ocupado}
              title="Guarda los cambios y publica una muestra real en el canal de bienvenida (sin pingues)"
            >
              {probando ? 'Publicando prueba…' : '🧪 Probar en el canal de bienvenida'}
            </button>
          </div>
          <p className="text-[11px] text-mist">
            «Probar» guarda los cambios actuales y publica una muestra con un avatar de ejemplo en el
            canal de bienvenida. El mensaje nunca pinguea a nadie (
            <code className="text-hextech-bright">{'allowedMentions: { parse: [] }'}</code>).
          </p>

          {aviso && (
            <div
              className={`rounded border px-4 py-2 text-sm ${
                aviso.tipo === 'ok'
                  ? 'border-hextech/40 bg-hextech/10 text-hextech-bright'
                  : 'border-red-500/40 bg-red-500/10 text-red-300'
              }`}
              role="status"
            >
              {aviso.texto}
            </div>
          )}
        </div>

        {/* Columna derecha: vista previa en vivo */}
        <div className="space-y-2">
          <span className="block text-xs tracking-wider text-mist">
            Vista previa (avatar de ejemplo) — lienzo 1024×512
          </span>
          <div
            className="relative w-full overflow-hidden rounded-lg border border-gold-dark/40 shadow-inner"
            style={{ aspectRatio: '2 / 1', backgroundColor: '#0b1120', containerType: 'inline-size' }}
          >
            {/* Fondo (cover centrado, como el compositor). */}
            {fondoPreview !== null && (
              <img
                src={fondoPreview}
                alt="Fondo de la tarjeta"
                className="absolute inset-0 h-full w-full object-cover"
              />
            )}
            {/* Avatar de ejemplo: círculo centrado (256 px sobre 512 = 50% del alto). */}
            <img
              src={AVATAR_EJEMPLO}
              alt="Avatar de ejemplo"
              className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{ height: '50%', width: 'auto' }}
            />
            {/* Marco/círculo central (contain centrado, sin deformar). */}
            {marcoPreview !== null && (
              <img
                src={marcoPreview}
                alt="Marco de la tarjeta"
                className="absolute inset-0 h-full w-full object-contain"
              />
            )}
            {/* Texto superior quemado. */}
            <p
              className="absolute inset-x-0 top-[6%] px-4 text-center font-bold uppercase tracking-widest text-white"
              style={{
                fontSize: 'clamp(13px, 5cqw, 44px)',
                textShadow: '2px 2px 0 #000, -2px 2px 0 #000, 2px -2px 0 #000, -2px -2px 0 #000',
              }}
            >
              {topTextPreview}
            </p>
          </div>
          <p className="text-[11px] text-mist">
            La vista previa replica el encuadre del compositor: fondo <em>cover</em>, avatar círculo
            centrado, marco <em>contain</em> y texto superior con sombra. El resultado real puede
            variar según la resolución de tus imágenes.
          </p>
          {config?.updatedAt && (
            <p className="text-[11px] text-mist">
              Última actualización:{' '}
              {new Date(config.updatedAt).toLocaleString('es-CO')}
              {config.updatedBy ? ` · por ${config.updatedBy}` : ''}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}