/**
 * Sección "Anuncios de noticias de LoL" del panel de administración `/admin`:
 * control del worker que publica automáticamente las noticias oficiales de
 * League of Legends (es-mx con fallback es-es) en el canal de anuncios
 * `1557863305224388648`.
 *
 * Permite:
 * - Ver el canal activo (`bot_channels` → `lol_news`) y cambiarlo.
 * - Activar/desactivar el worker (toggle persistente en `lol_news_state`).
 * - Ver la última revisión (fecha, resultado del scrapeo, publicaciones).
 * - Ver los últimos 10 artículos registrados (sembrados vs publicados).
 * - **Forzar revisión** (mismo `tick()` del worker, respeta deduplicación y
 *   topes) y **publicar una prueba** (footer 🧪, sin ping, no se registra).
 *
 * Endpoints: `GET /api/admin/discord/news`, `POST …/toggle`, `POST …/channel`,
 * `POST …/sync`, `POST …/test` (protegidos por DISCORD_ADMIN_IDS; las
 * publicaciones SIEMPRE llevan `allowedMentions: { parse: [] }`).
 */

import { useCallback, useEffect, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import type { AdminNewsGetResponse } from '../types';

/** Formato corto de fecha/hora para el panel. */
function fechaCorta(iso: string | null): string {
  if (!iso) return '—';
  const fecha = new Date(iso);
  if (Number.isNaN(fecha.getTime())) return '—';
  return fecha.toLocaleString('es-MX', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Etiqueta legible de la categoría de un anuncio. */
function etiquetaCategoria(categoria: string): string {
  return categoria === 'patch-notes' ? '📄 Parche' : '🎮 Actualización';
}

/** Aviso uniforme de la sección (verde = ok, rojo = error). */
interface Aviso {
  tipo: 'ok' | 'error';
  texto: string;
}

/** Texto corto del último resultado del worker (diagnóstico). */
function describirResultado(resultado: Record<string, unknown> | null): string {
  if (!resultado) return 'sin datos todavía';
  const ok = resultado.ok === true;
  const partes: string[] = [];
  if (typeof resultado.scrapeados === 'number') partes.push(`${resultado.scrapeados} scrapeados`);
  if (typeof resultado.nuevos === 'number') partes.push(`${resultado.nuevos} nuevos`);
  if (typeof resultado.publicados === 'number') partes.push(`${resultado.publicados} publicados`);
  if (typeof resultado.sembrados === 'number' && resultado.sembrados > 0) {
    partes.push(`${resultado.sembrados} sembrados (historial)`);
  }
  if (resultado.primerArranque === true) partes.push('primer arranque');
  const base = `${ok ? '✅' : '⚠️'} ${partes.length > 0 ? partes.join(' · ') : 'sin cambios'}`;
  const errores = Array.isArray(resultado.errores) ? (resultado.errores as unknown[]) : [];
  if (!ok && errores.length > 0) {
    return `${base} — ${String(errores[0])}`;
  }
  return base;
}

export default function AdminNoticiasLoL() {
  const [datos, setDatos] = useState<AdminNewsGetResponse | null>(null);
  const [cargando, setCargando] = useState(true);
  const [canalInput, setCanalInput] = useState('');
  const [guardando, setGuardando] = useState(false);
  const [sincronizando, setSincronizando] = useState(false);
  const [probando, setProbando] = useState(false);
  const [aviso, setAviso] = useState<Aviso | null>(null);

  const cargarDatos = useCallback(async () => {
    setCargando(true);
    try {
      const respuesta = await api.adminNewsGet();
      setDatos(respuesta);
      setCanalInput(respuesta.canal.channelId);
    } catch (error) {
      setAviso({
        tipo: 'error',
        texto: apiErrorMessage(error, 'No se pudo cargar el estado de las noticias de LoL.'),
      });
    } finally {
      setCargando(false);
    }
  }, []);

  useEffect(() => {
    void cargarDatos();
  }, [cargarDatos]);

  /** Alterna el worker activo/inactivo. */
  const alternar = useCallback(async () => {
    if (!datos) return;
    setAviso(null);
    setGuardando(true);
    try {
      const nuevoEnabled = !datos.estado.enabled;
      await api.adminNewsToggle(nuevoEnabled);
      setAviso({
        tipo: 'ok',
        texto: nuevoEnabled
          ? '✅ Anuncios de noticias ACTIVADOS: el worker publicará las novedades en el canal.'
          : '⏸️ Anuncios de noticias DESACTIVADOS: no se publicará nada hasta reactivarlos.',
      });
      await cargarDatos();
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudo cambiar el estado.') });
    } finally {
      setGuardando(false);
    }
  }, [datos, cargarDatos]);

  /** Guarda el canal escrito (validación de snowflake también en el backend). */
  const guardarCanal = useCallback(async () => {
    const canalLimpio = canalInput.trim();
    if (!/^\d{17,20}$/.test(canalLimpio)) {
      setAviso({
        tipo: 'error',
        texto: 'El ID del canal debe ser un snowflake de Discord (17-20 dígitos).',
      });
      return;
    }
    setAviso(null);
    setGuardando(true);
    try {
      await api.adminNewsChannel(canalLimpio);
      setAviso({ tipo: 'ok', texto: `✅ Canal de anuncios actualizado a ${canalLimpio}.` });
      await cargarDatos();
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudo guardar el canal.') });
    } finally {
      setGuardando(false);
    }
  }, [canalInput, cargarDatos]);

  /** Fuerza una revisión inmediata (tick del worker). */
  const sincronizar = useCallback(async () => {
    setAviso(null);
    setSincronizando(true);
    try {
      await api.adminNewsSync();
      setAviso({
        tipo: 'ok',
        texto: '🔄 Revisión ejecutada: el resultado del ciclo quedó guardado abajo.',
      });
      await cargarDatos();
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudo forzar la revisión.') });
    } finally {
      setSincronizando(false);
    }
  }, [cargarDatos]);

  /** Publica una prueba (noticia más reciente, sin registrarla). */
  const probar = useCallback(async () => {
    setAviso(null);
    setProbando(true);
    try {
      const respuesta = await api.adminNewsTest();
      setAviso({
        tipo: 'ok',
        texto: `🧪 Prueba publicada en el canal de anuncios: «${respuesta.titulo ?? 'sin título'}».`,
      });
    } catch (error) {
      setAviso({ tipo: 'error', texto: apiErrorMessage(error, 'No se pudo publicar la prueba.') });
    } finally {
      setProbando(false);
    }
  }, []);

  if (cargando) {
    return (
      <section className="panel">
        <div className="panel-header">
          <h2 className="font-display text-lg tracking-widest text-gold-light">
            6 · ANUNCIOS DE NOTICIAS LOL
          </h2>
        </div>
        <p className="p-5 text-sm text-mist">Cargando estado del worker…</p>
      </section>
    );
  }

  const ocupado = guardando || sincronizando || probando;
  const canal = datos?.canal;
  const estado = datos?.estado;
  const activo = estado?.enabled === true;

  return (
    <section className="panel">
      <div className="panel-header">
        <h2 className="font-display text-lg tracking-widest text-gold-light">
          6 · ANUNCIOS DE NOTICIAS LOL
        </h2>
        <p className="mt-1 text-xs text-mist">
          El bot revisa cada 15 minutos las noticias oficiales (es-mx, con respaldo es-es) y publica
          las novedades en el canal de anuncios. NUNCA se pinge a nadie
          (<code className="text-hextech-bright">allowedMentions: {'{ parse: [] }'}</code>) y el
          primer arranque solo anuncia la noticia más reciente (el resto se siembra sin publicar).
        </p>
      </div>

      <div className="grid gap-6 p-5 lg:grid-cols-2">
        {/* Columna izquierda: control del worker y canal */}
        <div className="space-y-4">
          <div className="rounded border border-gold-dark/30 p-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <span className="block text-xs tracking-wider text-mist">Worker de anuncios</span>
                <span className={`text-sm font-semibold ${activo ? 'text-green-300' : 'text-red-300'}`}>
                  {activo ? '● ACTIVO' : '○ DESACTIVADO'}
                </span>
              </div>
              <button
                type="button"
                className={activo ? 'btn-ghost text-xs' : 'btn-gold text-xs'}
                onClick={() => void alternar()}
                disabled={ocupado}
              >
                {activo ? 'Desactivar' : 'Activar'}
              </button>
            </div>
            <p className="mt-2 text-[11px] text-mist">
              Última revisión: <strong>{fechaCorta(estado?.lastRunAt ?? null)}</strong> ·{' '}
              {describirResultado(estado?.lastResult ?? null)}
            </p>
            <p className="mt-1 text-[11px] text-mist">
              Registrados: <strong>{datos?.conteos.publicados ?? 0}</strong> publicados ·{' '}
              <strong>{datos?.conteos.sembrados ?? 0}</strong> sembrados
            </p>
          </div>

          <div className="rounded border border-gold-dark/30 p-3">
            <span className="mb-1 block text-xs tracking-wider text-mist">
              Canal de anuncios (activo:{' '}
              <code className="text-hextech-bright">{canal?.channelId ?? '—'}</code>
              {canal?.origen === 'default' ? ', por defecto' : ', configurado'})
            </span>
            <input
              className="input-rift"
              placeholder="1557863305224388648"
              value={canalInput}
              onChange={(event) => setCanalInput(event.target.value)}
              disabled={ocupado}
              aria-label="ID del canal de anuncios"
            />
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                className="btn-gold text-xs"
                onClick={() => void guardarCanal()}
                disabled={ocupado}
              >
                Guardar canal
              </button>
              <button
                type="button"
                className="btn-ghost text-xs"
                onClick={() => setCanalInput(datos?.canalPorDefecto ?? '')}
                disabled={ocupado}
              >
                Restaurar por defecto
              </button>
            </div>
            <p className="mt-1 text-[11px] text-mist">
              Por defecto: <code className="text-hextech-bright">{datos?.canalPorDefecto ?? '—'}</code>{' '}
              (#anuncios). No usar el canal de reportes ni el chat general.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn-ghost text-xs"
              onClick={() => void sincronizar()}
              disabled={ocupado || !activo}
              title={activo ? 'Revisa los feeds ahora mismo' : 'Activa el worker primero'}
            >
              🔄 Forzar revisión
            </button>
            <button
              type="button"
              className="btn-ghost text-xs"
              onClick={() => void probar()}
              disabled={ocupado}
            >
              🧪 Publicar prueba
            </button>
          </div>
        </div>

        {/* Columna derecha: últimos artículos registrados */}
        <div className="space-y-2">
          <span className="block text-xs tracking-wider text-mist">
            Últimos artículos registrados
          </span>
          {(datos?.ultimos.length ?? 0) === 0 ? (
            <p className="text-xs text-mist">
              Todavía no hay artículos registrados: la próxima revisión sembrará el historial y
              publicará solo la noticia más reciente.
            </p>
          ) : (
            <ul className="space-y-2">
              {datos?.ultimos.map((anuncio) => (
                <li
                  key={anuncio.canonicalUrl}
                  className="rounded border border-gold-dark/30 p-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <a
                      href={anuncio.canonicalUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="font-semibold text-hextech-bright hover:underline"
                    >
                      {anuncio.title}
                    </a>
                    <span
                      className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] ${
                        anuncio.status === 'publicado'
                          ? 'bg-green-900/40 text-green-300'
                          : 'bg-slate-700/40 text-mist'
                      }`}
                    >
                      {anuncio.status === 'publicado' ? 'publicado' : 'sembrado'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-mist">
                    {etiquetaCategoria(anuncio.category)} · {fechaCorta(anuncio.publishedAt)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {aviso && (
        <p
          className={`mx-5 mb-5 rounded border p-3 text-sm ${
            aviso.tipo === 'ok'
              ? 'border-green-500/40 bg-green-900/20 text-green-200'
              : 'border-red-500/40 bg-red-900/20 text-red-200'
          }`}
          role="status"
        >
          {aviso.texto}
        </p>
      )}
    </section>
  );
}
