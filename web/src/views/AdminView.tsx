/**
 * Panel de administración `/admin` del portal LIGOLEYEN (solo miembros de
 * DISCORD_ADMIN_IDS; el backend vuelve a verificar la autorización en cada
 * petición a `/api/admin/discord/*`).
 *
 * Secciones:
 * 1. **Constructor de Embeds y Publicaciones**: selector de canal, contenido,
 *    embed completo (título, descripción, color con presets de marca, URLs,
 *    subida de imagen/miniatura, fields dinámicos) y vista previa en vivo
 *    estilo Discord antes de enviar.
 * 2. **Acciones Rápidas del Bot**: publicar el panel de vinculación, forzar la
 *    sincronización de un usuario y refresco masivo de cuentas vinculadas.
 * 3. **Historial de Publicaciones**: embeds enviados desde la web con botones
 *    "Cargar para editar" (edita el mensaje original sin reenviar) y
 *    "Eliminar".
 * 4. **Carga masiva de stickers y sonidos** (`AdminCargaMasiva`).
 * 5. **Tarjeta de bienvenida** (`AdminBienvenida`): configurador de la tarjeta
 *    compuesta que `guildMemberAdd` publica al entrar un miembro.
 * 6. **Anuncios de noticias de LoL** (`AdminNoticiasLoL`): control del worker
 *    que publica automáticamente las noticias oficiales en el canal de
 *    anuncios (toggle, canal, revisión forzada y prueba).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import { useAuth } from '../auth';
import AdminBienvenida from '../components/AdminBienvenida';
import AdminCargaMasiva from '../components/AdminCargaMasiva';
import AdminNoticiasLoL from '../components/AdminNoticiasLoL';
import type { AdminChannel, AdminEmbedField, AdminMessageRecord } from '../types';

/** Presets de color de marca para el embed (LIGOLEYEN / VALORANT / Discord). */
const COLORES_PRESET: Array<{ nombre: string; hex: string }> = [
  { nombre: 'LIGOLEYEN', hex: '#C8AA6E' },
  { nombre: 'Hextech', hex: '#0AC8B9' },
  { nombre: 'Grieta', hex: '#C89B3C' },
  { nombre: 'Valorant', hex: '#FF4655' },
  { nombre: 'Blurple', hex: '#5865F2' },
  { nombre: 'Dorado', hex: '#F1C40F' },
];

/** Estado del formulario del embed (Sección 1). */
interface EmbedForm {
  title: string;
  description: string;
  /** Color en hex con `#` (vacío = color por defecto de Discord). */
  color: string;
  url: string;
  thumbnailUrl: string;
  imageUrl: string;
  footerText: string;
  fields: AdminEmbedField[];
}

const EMBED_VACIO: EmbedForm = {
  title: '',
  description: '',
  color: '#C8AA6E',
  url: '',
  thumbnailUrl: '',
  imageUrl: '',
  footerText: '',
  fields: [],
};

/** Entero 24 bits → hex con `#` (para recargar un embed guardado). */
function colorANombreHex(color: number | null): string {
  if (color === null) return '';
  return `#${color.toString(16).padStart(6, '0').toUpperCase()}`;
}

/** Hex `#RRGGBB` → entero 24 bits; null si no es válido. */
function hexAColor(hex: string): number | null {
  const limpio = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(limpio)) return null;
  return Number.parseInt(limpio, 16);
}

/** Aviso uniforme de la vista (verde = ok, rojo = error). */
interface Aviso {
  tipo: 'ok' | 'error';
  texto: string;
}

function BannerAviso({ aviso, onCerrar }: { aviso: Aviso; onCerrar: () => void }) {
  return (
    <div
      className={`mb-4 flex items-start justify-between gap-3 rounded border px-4 py-2 text-sm ${
        aviso.tipo === 'ok'
          ? 'border-hextech/40 bg-hextech/10 text-hextech-bright'
          : 'border-red-500/40 bg-red-500/10 text-red-300'
      }`}
      role="status"
    >
      <span>{aviso.texto}</span>
      <button
        type="button"
        onClick={onCerrar}
        className="text-xs opacity-70 transition hover:opacity-100"
        aria-label="Cerrar aviso"
      >
        ✕
      </button>
    </div>
  );
}

// ── Vista previa en vivo estilo Discord ──────────────────────────────────────

interface VistaPreviaProps {
  contenido: string;
  embed: EmbedForm;
  imagenDataUrl: string | null;
  miniaturaDataUrl: string | null;
}

/**
 * Réplica aproximada de un mensaje de Discord con embed: borde de color,
 * autor, título, descripción, imagen/miniatura, fields y pie. Se actualiza en
 * vivo con cada tecla para revisar el resultado ANTES de publicar.
 */
function VistaPreviaDiscord({ contenido, embed, imagenDataUrl, miniaturaDataUrl }: VistaPreviaProps) {
  const color = hexAColor(embed.color);
  const colorCss = color === null ? '#4e5058' : `#${color.toString(16).padStart(6, '0')}`;
  const campos = embed.fields.filter((field) => field.name.trim() || field.value.trim());
  const imagenFinal = imagenDataUrl ?? (embed.imageUrl.trim() || null);
  const miniaturaFinal = miniaturaDataUrl ?? (embed.thumbnailUrl.trim() || null);
  const hayAlgo =
    contenido.trim() ||
    embed.title.trim() ||
    embed.description.trim() ||
    embed.footerText.trim() ||
    embed.url.trim() ||
    campos.length > 0 ||
    imagenFinal !== null ||
    miniaturaFinal !== null;

  return (
    <div className="rounded-lg bg-[#313338] p-4 shadow-inner">
      <div className="mb-2 flex items-center gap-2">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#5865f2] text-sm font-bold text-white">
          L
        </span>
        <div className="leading-tight">
          <span className="text-sm font-semibold text-white">LOLSITO</span>
          <span className="ml-1 rounded bg-[#5865f2] px-1 py-px text-[10px] font-semibold text-white">
            APP
          </span>
          <span className="ml-2 text-[11px] text-[#949ba4]">hoy a las ahora</span>
        </div>
      </div>

      {contenido.trim() && (
        <p className="mb-2 whitespace-pre-wrap text-sm text-[#dbdee1]">{contenido}</p>
      )}

      {hayAlgo ? (
        <div className="mt-1 flex gap-3">
          <div className="min-w-0 flex-1">
            <div
              className="rounded bg-[#2b2d31] p-3"
              style={{ borderLeft: `4px solid ${colorCss}` }}
            >
              {embed.title.trim() && (
                <a
                  className="block text-sm font-semibold text-[#00a8fc] hover:underline"
                  href={embed.url.trim() || undefined}
                  onClick={(event) => event.preventDefault()}
                >
                  {embed.title}
                </a>
              )}
              {embed.description.trim() && (
                <p className="mt-1 whitespace-pre-wrap text-sm text-[#dbdee1]">
                  {embed.description}
                </p>
              )}
              {campos.length > 0 && (
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {campos.map((field, indice) => (
                    <div
                      key={indice}
                      className={field.inline ? 'sm:col-span-1' : 'sm:col-span-3'}
                    >
                      <p className="text-xs font-semibold text-white">{field.name || '\u200b'}</p>
                      <p className="whitespace-pre-wrap text-xs text-[#dbdee1]">{field.value}</p>
                    </div>
                  ))}
                </div>
              )}
              {imagenFinal && (
                <img
                  src={imagenFinal}
                  alt="Imagen del embed"
                  className="mt-2 max-h-64 w-auto max-w-full rounded object-contain"
                />
              )}
              {embed.footerText.trim() && (
                <p className="mt-2 text-[11px] text-[#949ba4]">{embed.footerText}</p>
              )}
            </div>
          </div>
          {miniaturaFinal && (
            <img
              src={miniaturaFinal}
              alt="Miniatura del embed"
              className="h-20 w-20 shrink-0 self-start rounded object-cover"
            />
          )}
        </div>
      ) : (
        <p className="rounded bg-[#2b2d31] p-3 text-xs italic text-[#949ba4]">
          La vista previa aparecerá aquí mientras escribes…
        </p>
      )}
    </div>
  );
}

// ── Vista principal ──────────────────────────────────────────────────────────

export default function AdminView() {
  const { isAdmin } = useAuth();

  // Sección 1 — constructor de embeds
  const [canales, setCanales] = useState<AdminChannel[]>([]);
  const [cargandoCanales, setCargandoCanales] = useState(true);
  const [canalId, setCanalId] = useState('');
  const [contenido, setContenido] = useState('');
  const [embed, setEmbed] = useState<EmbedForm>(EMBED_VACIO);
  const [imagenDataUrl, setImagenDataUrl] = useState<string | null>(null);
  const [miniaturaDataUrl, setMiniaturaDataUrl] = useState<string | null>(null);
  const [editandoMessageId, setEditandoMessageId] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);

  // Sección 3 — historial
  const [historial, setHistorial] = useState<AdminMessageRecord[]>([]);
  const [cargandoHistorial, setCargandoHistorial] = useState(true);

  // Acciones rápidas (Sección 2)
  const [accionOcupada, setAccionOcupada] = useState<string | null>(null);
  const [usuarioSyncId, setUsuarioSyncId] = useState('');

  const [aviso, setAviso] = useState<Aviso | null>(null);
  const [avisoAccion, setAvisoAccion] = useState<Aviso | null>(null);

  const formularioRef = useRef<HTMLDivElement | null>(null);

  /** Nombre legible del canal seleccionado (para avisos y tabla). */
  const nombreCanal = useMemo(() => {
    const canal = canales.find((candidate) => candidate.id === canalId);
    return canal ? `#${canal.nombre}` : canalId || '(sin canal)';
  }, [canales, canalId]);

  const cargarCanales = useCallback(async () => {
    setCargandoCanales(true);
    try {
      const response = await api.adminChannels();
      setCanales(response.channels);
      setCanalId((actual) => actual || response.channels[0]?.id || '');
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudieron cargar los canales.') });
    } finally {
      setCargandoCanales(false);
    }
  }, []);

  const cargarHistorial = useCallback(async () => {
    setCargandoHistorial(true);
    try {
      const response = await api.adminMessages();
      setHistorial(response.messages);
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudo cargar el historial.') });
    } finally {
      setCargandoHistorial(false);
    }
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    void cargarCanales();
    void cargarHistorial();
  }, [isAdmin, cargarCanales, cargarHistorial]);

  /** Convierte un archivo de imagen en data URL base64 (límite 8 MB). */
  const manejarArchivoImagen = useCallback(
    (tipo: 'principal' | 'miniatura', archivo: File | null) => {
      if (!archivo) return;
      if (archivo.size > 8 * 1024 * 1024) {
        setAviso({ tipo: 'error', texto: 'La imagen supera el límite de 8 MB.' });
        return;
      }
      const lector = new FileReader();
      lector.onload = () => {
        const dataUrl = typeof lector.result === 'string' ? lector.result : null;
        if (!dataUrl) return;
        if (tipo === 'principal') setImagenDataUrl(dataUrl);
        else setMiniaturaDataUrl(dataUrl);
      };
      lector.onerror = () =>
        setAviso({ tipo: 'error', texto: 'No se pudo leer el archivo de imagen.' });
      lector.readAsDataURL(archivo);
    },
    [],
  );

  const cambiarCampoEmbed = useCallback((campo: keyof EmbedForm, valor: string) => {
    setEmbed((actual) => ({ ...actual, [campo]: valor }));
  }, []);

  const actualizarField = useCallback((indice: number, cambios: Partial<AdminEmbedField>) => {
    setEmbed((actual) => ({
      ...actual,
      fields: actual.fields.map((field, i) => (i === indice ? { ...field, ...cambios } : field)),
    }));
  }, []);

  const agregarField = useCallback(() => {
    setEmbed((actual) =>
      actual.fields.length >= 25
        ? actual
        : { ...actual, fields: [...actual.fields, { name: '', value: '', inline: false }] },
    );
  }, []);

  const quitarField = useCallback((indice: number) => {
    setEmbed((actual) => ({
      ...actual,
      fields: actual.fields.filter((_, i) => i !== indice),
    }));
  }, []);

  /** Restablece el formulario del constructor (fin de edición o limpieza). */
  const limpiarFormulario = useCallback(() => {
    setContenido('');
    setEmbed(EMBED_VACIO);
    setImagenDataUrl(null);
    setMiniaturaDataUrl(null);
    setEditandoMessageId(null);
  }, []);

  /** ¿El embed actual tiene algún campo con contenido? */
  const embedTieneContenido = useMemo(() => {
    return (
      embed.title.trim() !== '' ||
      embed.description.trim() !== '' ||
      embed.url.trim() !== '' ||
      embed.thumbnailUrl.trim() !== '' ||
      embed.imageUrl.trim() !== '' ||
      embed.footerText.trim() !== '' ||
      embed.fields.some((field) => field.name.trim() !== '' || field.value.trim() !== '') ||
      imagenDataUrl !== null ||
      miniaturaDataUrl !== null
    );
  }, [embed, imagenDataUrl, miniaturaDataUrl]);

  /** Sección 1: publica un mensaje nuevo o edita el original en edición. */
  const publicar = useCallback(async () => {
    setAviso(null);
    if (!canalId) {
      setAviso({ tipo: 'error', texto: 'Elige primero el canal destino.' });
      return;
    }
    if (!contenido.trim() && !embedTieneContenido) {
      setAviso({
        tipo: 'error',
        texto: 'Escribe un contenido o construye un embed antes de enviar.',
      });
      return;
    }
    if (contenido && /@everyone|@here/i.test(contenido)) {
      setAviso({
        tipo: 'error',
        texto: 'El contenido no puede incluir @everyone ni @here (el panel nunca pinguea a nadie).',
      });
      return;
    }

    setEnviando(true);
    try {
      const camposEmbed = embed.fields
        .filter((field) => field.name.trim() || field.value.trim())
        .map((field) => ({ name: field.name.trim() || '—', value: field.value.trim() || '—', inline: field.inline }));

      const embedBody = embedTieneContenido
        ? {
            ...(embed.title.trim() ? { title: embed.title.trim() } : {}),
            ...(embed.description.trim() ? { description: embed.description.trim() } : {}),
            ...(hexAColor(embed.color) !== null ? { color: embed.color.trim() } : {}),
            ...(embed.url.trim() ? { url: embed.url.trim() } : {}),
            ...(embed.thumbnailUrl.trim() ? { thumbnailUrl: embed.thumbnailUrl.trim() } : {}),
            ...(embed.imageUrl.trim() ? { imageUrl: embed.imageUrl.trim() } : {}),
            ...(embed.footerText.trim() ? { footerText: embed.footerText.trim() } : {}),
            ...(camposEmbed.length > 0 ? { fields: camposEmbed } : {}),
          }
        : undefined;

      const resultado = await api.adminSendMessage({
        channelId: canalId,
        ...(editandoMessageId ? { messageId: editandoMessageId } : {}),
        ...(contenido.trim() ? { content: contenido.trim() } : {}),
        ...(embedBody ? { embed: embedBody } : {}),
        ...(imagenDataUrl ? { imageDataUrl: imagenDataUrl } : {}),
        ...(miniaturaDataUrl ? { thumbnailDataUrl: miniaturaDataUrl } : {}),
      });

      setAviso({
        tipo: 'ok',
        texto: resultado.editado
          ? `✅ Mensaje actualizado en ${nombreCanal} (edición del original).`
          : `✅ Publicado en ${nombreCanal}.`,
      });
      limpiarFormulario();
      void cargarHistorial();
    } catch (error) {
      setAviso({
        tipo: 'error',
        texto: apiErrorMessage(error, 'No se pudo publicar el mensaje en Discord.'),
      });
    } finally {
      setEnviando(false);
    }
  }, [
    canalId,
    contenido,
    embedTieneContenido,
    editandoMessageId,
    embed,
    imagenDataUrl,
    miniaturaDataUrl,
    nombreCanal,
    limpiarFormulario,
    cargarHistorial,
  ]);

  /** Sección 3: carga una publicación del historial en el constructor para editarla. */
  const cargarParaEditar = useCallback((registro: AdminMessageRecord) => {
    const payload = registro.payload;
    const embedGuardado = payload.embed;
    setCanalId(registro.channelId);
    setContenido(payload.content ?? '');
    setEmbed({
      title: embedGuardado?.title ?? '',
      description: embedGuardado?.description ?? '',
      color: colorANombreHex(embedGuardado?.color ?? null),
      url: embedGuardado?.url ?? '',
      thumbnailUrl: embedGuardado?.thumbnailUrl ?? '',
      imageUrl: embedGuardado?.imageUrl ?? '',
      footerText: embedGuardado?.footerText ?? '',
      fields: embedGuardado?.fields ?? [],
    });
    // Las imágenes subidas como archivo no se pueden recargar (no se guardan
    // en base64); el admin puede volver a subirlas o pegar una URL.
    setImagenDataUrl(null);
    setMiniaturaDataUrl(null);
    setEditandoMessageId(registro.messageId);
    setAviso({
      tipo: 'ok',
      texto: `✏️ Editando el mensaje ${registro.messageId}${
        embedGuardado?.imagenPrincipalSubida || embedGuardado?.miniaturaSubida
          ? ' (las imágenes subidas como archivo deben volverse a adjuntar)'
          : ''
      }. Al guardar se actualizará el mensaje original en Discord.`,
    });
    formularioRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  /** Sección 3: elimina el mensaje en Discord y su registro del historial. */
  const eliminarPublicacion = useCallback(async (registro: AdminMessageRecord) => {
    const confirmado = window.confirm(
      `¿Eliminar el mensaje ${registro.messageId} en Discord? Esta acción no se puede deshacer.`,
    );
    if (!confirmado) return;
    try {
      await api.adminDeleteMessage(registro.messageId);
      setAviso({ tipo: 'ok', texto: '🗑️ Mensaje eliminado de Discord y del historial.' });
      setEditandoMessageId((actual) => (actual === registro.messageId ? null : actual));
      void cargarHistorial();
    } catch (error) {
      setAviso({
        tipo: 'error',
        texto: apiErrorMessage(error, 'No se pudo eliminar el mensaje.'),
      });
    }
  }, [cargarHistorial]);

  /** Sección 2: acciones rápidas del bot. */
  const ejecutarAccion = useCallback(
    async (
      clave: string,
      body: Parameters<typeof api.adminAction>[0],
      mensajeExito: (resultado: Awaited<ReturnType<typeof api.adminAction>>) => string,
    ) => {
      setAvisoAccion(null);
      setAccionOcupada(clave);
      try {
        const resultado = await api.adminAction(body);
        setAvisoAccion({ tipo: 'ok', texto: mensajeExito(resultado) });
        if (body.action === 'publicar_panel_vinculacion') void cargarHistorial();
      } catch (error) {
        setAvisoAccion({
          tipo: 'error',
          texto: apiErrorMessage(error, 'La acción falló. Revisa los datos e inténtalo de nuevo.',
          ),
        });
      } finally {
        setAccionOcupada(null);
      }
    },
    [cargarHistorial],
  );

  if (!isAdmin) {
    return (
      <div className="panel mx-auto max-w-xl p-8 text-center">
        <h1 className="section-title">ACCESO RESTRINGIDO</h1>
        <p className="section-subtitle">
          Esta vista está reservada para los administradores del servidor (lista
          `DISCORD_ADMIN_IDS`). Inicia sesión con una cuenta autorizada.
        </p>
      </div>
    );
  }

  const ocupado = enviando || accionOcupada !== null;

  return (
    <div className="space-y-8">
      <header>
        <h1 className="section-title">PANEL DE ADMINISTRACIÓN</h1>
        <p className="section-subtitle">
          Publica y modera mensajes del bot LOLSITO sin llenar la barra `/` de
          Discord con comandos de admin. Todas las rutas están protegidas por
          `DISCORD_ADMIN_IDS` y auditadas en PostgreSQL.
        </p>
      </header>

      {aviso && <BannerAviso aviso={aviso} onCerrar={() => setAviso(null)} />}

      {/* ── Sección 1 — Constructor de Embeds y Publicaciones ── */}
      <section className="panel" ref={formularioRef}>
        <div className="panel-header flex items-center justify-between">
          <h2 className="font-display text-lg tracking-widest text-gold-light">
            1 · CONSTRUCTOR DE EMBEDS Y PUBLICACIONES
          </h2>
          {editandoMessageId && (
            <span className="rounded border border-hextech/60 bg-hextech/10 px-2 py-1 text-[11px] text-hextech-bright">
              ✏️ Editando {editandoMessageId}
            </span>
          )}
        </div>

        <div className="grid gap-6 p-5 lg:grid-cols-2">
          {/* Columna izquierda: formulario */}
          <div className="space-y-4">
            <div>
              <label className="mb-1 block text-xs tracking-wider text-mist" htmlFor="admin-canal">
                Canal destino *
              </label>
              <select
                id="admin-canal"
                className="input-rift"
                value={canalId}
                onChange={(event) => setCanalId(event.target.value)}
                disabled={cargandoCanales}
              >
                <option value="">
                  {cargandoCanales ? 'Cargando canales…' : '— Elige un canal —'}
                </option>
                {canales.map((canal) => (
                  <option key={canal.id} value={canal.id}>
                    #{canal.nombre}
                    {canal.categoria ? ` · ${canal.categoria}` : ''} ({canal.tipo})
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-mist">
                Solo canales de texto/anuncios del servidor LOLSITO. Las menciones
                @everyone/@here están bloqueadas.
              </p>
            </div>

            <div>
              <label className="mb-1 block text-xs tracking-wider text-mist" htmlFor="admin-contenido">
                Contenido (texto plano fuera del embed)
              </label>
              <textarea
                id="admin-contenido"
                className="input-rift min-h-[70px] resize-y"
                maxLength={2000}
                placeholder="Texto que acompaña al embed (opcional, máx. 2000 caracteres)…"
                value={contenido}
                onChange={(event) => setContenido(event.target.value)}
              />
            </div>

            <fieldset className="space-y-3 rounded border border-gold-dark/40 p-3">
              <legend className="px-1 text-xs tracking-wider text-gold">EMBED</legend>

              <div>
                <label className="mb-1 block text-xs tracking-wider text-mist" htmlFor="admin-embed-titulo">
                  Título
                </label>
                <input
                  id="admin-embed-titulo"
                  className="input-rift"
                  maxLength={256}
                  placeholder="Título del embed"
                  value={embed.title}
                  onChange={(event) => cambiarCampoEmbed('title', event.target.value)}
                />
              </div>

              <div>
                <label className="mb-1 block text-xs tracking-wider text-mist" htmlFor="admin-embed-descripcion">
                  Descripción
                </label>
                <textarea
                  id="admin-embed-descripcion"
                  className="input-rift min-h-[110px] resize-y"
                  maxLength={4096}
                  placeholder="Descripción (admite saltos de línea y **negrita** de Discord)…"
                  value={embed.description}
                  onChange={(event) => cambiarCampoEmbed('description', event.target.value)}
                />
              </div>

              <div>
                <span className="mb-1 block text-xs tracking-wider text-mist">
                  Color (presets de marca)
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {COLORES_PRESET.map((preset) => (
                    <button
                      key={preset.hex}
                      type="button"
                      title={preset.nombre}
                      onClick={() => cambiarCampoEmbed('color', preset.hex)}
                      className={`h-7 w-7 rounded-full border-2 transition ${
                        embed.color.toUpperCase() === preset.hex
                          ? 'border-white shadow-goldglow'
                          : 'border-transparent hover:border-gold'
                      }`}
                      style={{ backgroundColor: preset.hex }}
                      aria-label={`Color ${preset.nombre}`}
                    />
                  ))}
                  <input
                    type="color"
                    className="h-8 w-10 cursor-pointer rounded border border-gold-dark/60 bg-rift-950"
                    value={hexAColor(embed.color) === null ? '#C8AA6E' : `#${hexAColor(embed.color)?.toString(16).padStart(6, '0')}`}
                    onChange={(event) => cambiarCampoEmbed('color', event.target.value.toUpperCase())}
                    aria-label="Selector de color libre"
                  />
                  <input
                    className="input-rift w-28"
                    maxLength={7}
                    placeholder="#RRGGBB"
                    value={embed.color}
                    onChange={(event) => cambiarCampoEmbed('color', event.target.value)}
                    aria-label="Color en hexadecimal"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs tracking-wider text-mist" htmlFor="admin-embed-url">
                    URL del título
                  </label>
                  <input
                    id="admin-embed-url"
                    className="input-rift"
                    placeholder="https://…"
                    value={embed.url}
                    onChange={(event) => cambiarCampoEmbed('url', event.target.value)}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs tracking-wider text-mist" htmlFor="admin-embed-pie">
                    Pie de página
                  </label>
                  <input
                    id="admin-embed-pie"
                    className="input-rift"
                    maxLength={256}
                    placeholder="LOLSITO • …"
                    value={embed.footerText}
                    onChange={(event) => cambiarCampoEmbed('footerText', event.target.value)}
                  />
                </div>
              </div>

              {/* Imagen principal: URL o archivo */}
              <div className="rounded border border-gold-dark/30 p-3">
                <span className="mb-1 block text-xs tracking-wider text-mist">
                  Imagen principal (URL o subida de archivo ≤ 8 MB)
                </span>
                <input
                  className="input-rift"
                  placeholder="https://cdn.ejemplo.com/imagen.png"
                  value={embed.imageUrl}
                  onChange={(event) => cambiarCampoEmbed('imageUrl', event.target.value)}
                  aria-label="URL de la imagen principal"
                />
                <div className="mt-2 flex items-center gap-3">
                  <label className="btn-ghost cursor-pointer text-xs">
                    📁 Subir archivo
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/gif,image/webp"
                      className="hidden"
                      onChange={(event) => {
                        manejarArchivoImagen('principal', event.target.files?.[0] ?? null);
                        event.target.value = '';
                      }}
                    />
                  </label>
                  {imagenDataUrl && (
                    <span className="flex items-center gap-2 text-xs text-hextech-bright">
                      <img src={imagenDataUrl} alt="Miniatura de la subida" className="h-8 w-8 rounded object-cover" />
                      Archivo listo
                      <button type="button" className="text-red-300 hover:text-red-200" onClick={() => setImagenDataUrl(null)}>
                        ✕ quitar
                      </button>
                    </span>
                  )}
                </div>
              </div>

              {/* Miniatura: URL o archivo */}
              <div className="rounded border border-gold-dark/30 p-3">
                <span className="mb-1 block text-xs tracking-wider text-mist">
                  Miniatura (URL o subida de archivo ≤ 8 MB)
                </span>
                <input
                  className="input-rift"
                  placeholder="https://cdn.ejemplo.com/miniatura.png"
                  value={embed.thumbnailUrl}
                  onChange={(event) => cambiarCampoEmbed('thumbnailUrl', event.target.value)}
                  aria-label="URL de la miniatura"
                />
                <div className="mt-2 flex items-center gap-3">
                  <label className="btn-ghost cursor-pointer text-xs">
                    📁 Subir archivo
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/gif,image/webp"
                      className="hidden"
                      onChange={(event) => {
                        manejarArchivoImagen('miniatura', event.target.files?.[0] ?? null);
                        event.target.value = '';
                      }}
                    />
                  </label>
                  {miniaturaDataUrl && (
                    <span className="flex items-center gap-2 text-xs text-hextech-bright">
                      <img src={miniaturaDataUrl} alt="Miniatura de la subida" className="h-8 w-8 rounded object-cover" />
                      Archivo listo
                      <button type="button" className="text-red-300 hover:text-red-200" onClick={() => setMiniaturaDataUrl(null)}>
                        ✕ quitar
                      </button>
                    </span>
                  )}
                </div>
              </div>

              {/* Fields dinámicos */}
              <div className="space-y-2">
                <span className="block text-xs tracking-wider text-mist">
                  Campos del embed (máx. 25)
                </span>
                {embed.fields.map((field, indice) => (
                  <div key={indice} className="flex items-start gap-2">
                    <input
                      className="input-rift w-1/3"
                      maxLength={256}
                      placeholder="Nombre del field"
                      value={field.name}
                      onChange={(event) => actualizarField(indice, { name: event.target.value })}
                      aria-label={`Nombre del field ${indice + 1}`}
                    />
                    <input
                      className="input-rift flex-1"
                      maxLength={1024}
                      placeholder="Valor del field"
                      value={field.value}
                      onChange={(event) => actualizarField(indice, { value: event.target.value })}
                      aria-label={`Valor del field ${indice + 1}`}
                    />
                    <label className="mt-2 flex shrink-0 items-center gap-1 text-[11px] text-mist">
                      <input
                        type="checkbox"
                        checked={field.inline}
                        onChange={(event) => actualizarField(indice, { inline: event.target.checked })}
                      />
                      inline
                    </label>
                    <button
                      type="button"
                      className="mt-1 text-red-300 transition hover:text-red-200"
                      onClick={() => quitarField(indice)}
                      aria-label={`Quitar field ${indice + 1}`}
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <button type="button" className="btn-ghost text-xs" onClick={agregarField} disabled={embed.fields.length >= 25}>
                  + Agregar field
                </button>
              </div>
            </fieldset>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="btn-gold"
                onClick={() => void publicar()}
                disabled={ocupado || !canalId}
              >
                {enviando
                  ? 'Publicando…'
                  : editandoMessageId
                    ? '💾 Guardar cambios (edita el original)'
                    : '🚀 Publicar en Discord'}
              </button>
              {editandoMessageId && (
                <button type="button" className="btn-ghost" onClick={limpiarFormulario} disabled={enviando}>
                  Cancelar edición
                </button>
              )}
              <button type="button" className="btn-ghost" onClick={limpiarFormulario} disabled={enviando}>
                Limpiar formulario
              </button>
            </div>
          </div>

          {/* Columna derecha: vista previa en vivo */}
          <div className="space-y-2">
            <span className="block text-xs tracking-wider text-mist">
              Vista previa en vivo (estilo Discord) — destino: {nombreCanal}
            </span>
            <VistaPreviaDiscord
              contenido={contenido}
              embed={embed}
              imagenDataUrl={imagenDataUrl}
              miniaturaDataUrl={miniaturaDataUrl}
            />
            <p className="text-[11px] text-mist">
              El mensaje se envía SIEMPRE con{' '}
              <code className="text-hextech-bright">{'allowedMentions: { parse: [] }'}</code>: sin
              @everyone/@here ni pings accidentales. Las menciones explícitas
              `&lt;#id&gt;` / `&lt;@&amp;id&gt;` se muestran como enlace pero no
              notifican.
            </p>
          </div>
        </div>
      </section>

      {/* ── Sección 2 — Acciones Rápidas del Bot ── */}
      <section className="panel">
        <div className="panel-header">
          <h2 className="font-display text-lg tracking-widest text-gold-light">
            2 · ACCIONES RÁPIDAS DEL BOT
          </h2>
        </div>
        <div className="grid gap-4 p-5 md:grid-cols-3">
          {avisoAccion && (
            <div className="md:col-span-3">
              <BannerAviso aviso={avisoAccion} onCerrar={() => setAvisoAccion(null)} />
            </div>
          )}

          <div className="rounded border border-gold-dark/40 p-4">
            <h3 className="mb-2 font-display text-sm tracking-wider text-gold-light">
              🔗 Publicar Panel de Vinculación
            </h3>
            <p className="mb-3 text-xs text-mist">
              Publica el embed interactivo con botones (Vincular / Ver cuentas /
              Actualizar) en el canal seleccionado arriba.
            </p>
            <button
              type="button"
              className="btn-hextech w-full text-xs"
              disabled={ocupado || !canalId}
              onClick={() =>
                void ejecutarAccion(
                  'panel',
                  { action: 'publicar_panel_vinculacion', channelId: canalId },
                  () => `✅ Panel de vinculación publicado en ${nombreCanal}.`,
                )
              }
            >
              {accionOcupada === 'panel' ? 'Publicando…' : 'Publicar panel'}
            </button>
          </div>

          <div className="rounded border border-gold-dark/40 p-4">
            <h3 className="mb-2 font-display text-sm tracking-wider text-gold-light">
              🔄 Forzar Sync de Usuario
            </h3>
            <p className="mb-3 text-xs text-mist">
              Re-sincroniza ya los roles/rangos de LoL y VALORANT de un miembro
              (ignora el throttle de vigencia).
            </p>
            <input
              className="input-rift mb-2"
              placeholder="Discord ID del miembro (snowflake)"
              inputMode="numeric"
              value={usuarioSyncId}
              onChange={(event) => setUsuarioSyncId(event.target.value)}
              aria-label="Discord ID del miembro a sincronizar"
            />
            <button
              type="button"
              className="btn-hextech w-full text-xs"
              disabled={ocupado || !/^\d{17,20}$/.test(usuarioSyncId.trim())}
              onClick={() =>
                void ejecutarAccion(
                  'sync-usuario',
                  { action: 'sincronizar_usuario', discordUserId: usuarioSyncId.trim() },
                  (resultado) => {
                    const rangos = [
                      resultado.lol?.rankRole,
                      resultado.lol?.lineRole,
                      resultado.valorant?.rankRole,
                      resultado.valorant?.agentRole,
                    ].filter(Boolean);
                    return rangos.length > 0
                      ? `✅ Sincronizado: ${rangos.join(', ')}.`
                      : '✅ Sincronización ejecutada (revisa los avisos si el usuario no está vinculado).';
                  },
                )
              }
            >
              {accionOcupada === 'sync-usuario' ? 'Sincronizando…' : 'Forzar sincronización'}
            </button>
          </div>

          <div className="rounded border border-gold-dark/40 p-4">
            <h3 className="mb-2 font-display text-sm tracking-wider text-gold-light">
              ♻️ Refrescar Cuentas
            </h3>
            <p className="mb-3 text-xs text-mist">
              Dispara en segundo plano el refresco por lotes de TODAS las cuentas
              vinculadas (roles LoL + VALORANT, con pausas anti-rate-limit).
            </p>
            <button
              type="button"
              className="btn-hextech w-full text-xs"
              disabled={ocupado}
              onClick={() =>
                void ejecutarAccion(
                  'sync-todos',
                  { action: 'sincronizar_todos' },
                  (resultado) =>
                    `✅ Refresco en curso para ${resultado.total ?? 0} cuenta(s) vinculada(s). El progreso queda en los logs del bot.`,
                )
              }
            >
              {accionOcupada === 'sync-todos' ? 'Iniciando…' : 'Refrescar todas'}
            </button>
          </div>
        </div>
      </section>

      {/* ── Sección 3 — Historial de Publicaciones ── */}
      <section className="panel">
        <div className="panel-header flex items-center justify-between">
          <h2 className="font-display text-lg tracking-widest text-gold-light">
            3 · HISTORIAL DE PUBLICACIONES
          </h2>
          <button
            type="button"
            className="btn-ghost text-xs"
            onClick={() => void cargarHistorial()}
            disabled={cargandoHistorial}
          >
            {cargandoHistorial ? 'Cargando…' : '↻ Actualizar'}
          </button>
        </div>
        <div className="overflow-x-auto p-5">
          {cargandoHistorial ? (
            <p className="text-sm text-mist">Cargando historial…</p>
          ) : historial.length === 0 ? (
            <p className="text-sm text-mist">
              Todavía no hay publicaciones desde el panel web.
            </p>
          ) : (
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead>
                <tr className="border-b border-gold-dark/40 text-[11px] tracking-wider text-mist">
                  <th className="py-2 pr-3">TÍTULO</th>
                  <th className="py-2 pr-3">CANAL</th>
                  <th className="py-2 pr-3">MESSAGE ID</th>
                  <th className="py-2 pr-3">ACTUALIZADO</th>
                  <th className="py-2">ACCIONES</th>
                </tr>
              </thead>
              <tbody>
                {historial.map((registro) => {
                  const canal = canales.find((candidate) => candidate.id === registro.channelId);
                  const esPanel = registro.payload.panel === 'vinculacion';
                  const fecha = new Date(registro.updatedAt);
                  return (
                    <tr key={registro.id} className="border-b border-gold-dark/20 align-top">
                      <td className="py-2 pr-3">
                        <span className="text-parchment">
                          {registro.title ?? (esPanel ? 'Panel de vinculación' : '(sin título)')}
                        </span>
                        {esPanel && (
                          <span className="ml-2 rounded border border-hextech/50 px-1.5 py-px text-[10px] text-hextech-bright">
                            panel interactivo
                          </span>
                        )}
                        {registro.payload.content && (
                          <p className="mt-0.5 max-w-[260px] truncate text-[11px] text-mist">
                            {registro.payload.content}
                          </p>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-mist">
                        {canal ? `#${canal.nombre}` : registro.channelId}
                      </td>
                      <td className="py-2 pr-3 font-mono text-[11px] text-mist">
                        {registro.messageId}
                      </td>
                      <td className="py-2 pr-3 text-[11px] text-mist">
                        {Number.isNaN(fecha.getTime())
                          ? registro.updatedAt
                          : fecha.toLocaleString('es-CO')}
                      </td>
                      <td className="py-2">
                        <div className="flex gap-2">
                          <button
                            type="button"
                            className="btn-ghost px-2 py-1 text-[11px]"
                            disabled={esPanel || enviando}
                            title={
                              esPanel
                                ? 'El panel interactivo se edita solo; elimínalo y vuelve a publicarlo.'
                                : 'Carga la publicación en el constructor y edita el mensaje original'
                            }
                            onClick={() => cargarParaEditar(registro)}
                          >
                            ✏️ Editar
                          </button>
                          <button
                            type="button"
                            className="rounded border border-red-500/50 px-2 py-1 text-[11px] text-red-300 transition hover:bg-red-500/10 disabled:opacity-40"
                            disabled={enviando}
                            onClick={() => void eliminarPublicacion(registro)}
                          >
                            🗑️ Eliminar
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* ── Sección 4 — Carga masiva de stickers y sonidos ── */}
      <AdminCargaMasiva />

      {/* ── Sección 5 — Configurador de tarjeta de bienvenida ── */}
      <AdminBienvenida />

      {/* ── Sección 6 — Anuncios automáticos de noticias de LoL ── */}
      <AdminNoticiasLoL />
    </div>
  );
}
