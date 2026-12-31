import { useEffect, useMemo, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import { useAuth } from '../auth';
import { loadChampionCatalog, type ChampionCatalog, type ChampionEntry } from '../lib/champions';
import { discordDefaultAvatar, formatDateTime, splitRiotId } from '../lib/format';
import { normalizarMiembroPerfil } from '../lib/perfiles';
import type {
  CuentaPerfil,
  CuentaPerfilDetalle,
  HistorialPerfil,
  MiembroPerfil,
  PartidaLoLPPerfil,
  PartidaValorantPerfil,
  PerfilDetalleResponse,
  Top3Perfil,
} from '../types';

/**
 * Sección pública de Perfiles y Scouting de la comunidad (rutas `/perfiles` y
 * `/perfiles/:discordId`): tarjetas de todos los miembros de Discord con sus
 * cuentas vinculadas, rangos y descripción general; y el perfil completo por
 * miembro con selector de cuentas, Top 3 de campeones/agentes con arte oficial
 * y el historial de partidas guardadas en Neon (paginado).
 *
 * Diseño oscuro LIGOLEYEN (paneles con borde dorado, acentos hextech/oro) con
 * los tokens existentes del portal. La edición de la descripción solo se
 * ofrece al dueño del perfil autenticado (`POST /api/profiles/bio`).
 */

/** Ruta de la sección (la decide `App.tsx` según el pathname). */
type RutaPerfiles = { tipo: 'lista' } | { tipo: 'detalle'; discordId: string };

/** Longitud máxima de la descripción (debe coincidir con el backend). */
const BIO_MAX_CHARS = 280;

/** Etiquetas legibles de las colas de LoL del historial (id → nombre). */
const COLAS_LOL: Record<number, string> = {
  400: 'Normal (draft)',
  420: 'Solo/Dúo',
  430: 'Normal (ciegas)',
  440: 'Flex 5v5',
  450: 'ARAM',
  490: 'Quickplay',
  700: 'Clash',
  900: 'URF',
  1700: 'Arena',
  1710: 'Arena',
};

/** Carga (y memoiza) el catálogo de campeones de Data Dragon para los iconos. */
function useCatalogoCampeones(): ChampionCatalog | null {
  const [catalogo, setCatalogo] = useState<ChampionCatalog | null>(null);
  useEffect(() => {
    let cancelado = false;
    loadChampionCatalog()
      .then((cargado) => {
        if (!cancelado) setCatalogo(cargado);
      })
      .catch(() => {
        // Sin catálogo los campeones se muestran solo con su nombre (fallback).
      });
    return () => {
      cancelado = true;
    };
  }, []);
  return catalogo;
}

/** Índice clave numérica de Data Dragon → campeón (resuelve iconos del historial). */
function useCampeonesPorClave(catalogo: ChampionCatalog | null): Map<string, ChampionEntry> {
  return useMemo(() => {
    const mapa = new Map<string, ChampionEntry>();
    for (const champion of catalogo?.champions ?? []) mapa.set(champion.key, champion);
    return mapa;
  }, [catalogo]);
}

/** Panel de error con reintento (la sección es pública: nunca pide login). */
function AvisoError({ mensaje, onRetry }: { mensaje: string; onRetry: () => void }) {
  return (
    <div className="panel border-red-500/40 p-6 text-center">
      <p className="text-sm text-red-300">{mensaje}</p>
      <button type="button" onClick={onRetry} className="btn-ghost mt-4">
        Reintentar
      </button>
    </div>
  );
}

/** Esqueleto de carga con el estilo del portal. */
function Esqueleto({ filas = 3 }: { filas?: number }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true">
      {Array.from({ length: filas }, (_, indice) => (
        <div key={indice} className="panel h-44 animate-pulse bg-rift-900/60" />
      ))}
    </div>
  );
}

/**
 * Texto de rango de una cuenta (LoL: SoloQ con fallback a Flex; VALORANT:
 * etiqueta). Defensivo: `rango` y sus colas pueden llegar `null`/ausentes de
 * un backend antiguo o con datos parciales.
 */
function textoRangoCuenta(cuenta: CuentaPerfil | null | undefined): string {
  if (!cuenta) return 'Sin clasificar';
  if (cuenta.juego === 'valorant') return cuenta.rango?.valorant?.etiqueta ?? 'Sin rango';
  return cuenta.rango?.solo?.rank ?? cuenta.rango?.flex?.rank ?? 'Sin clasificar';
}

/** Chip de cuenta vinculada (juego + Riot ID + rango) para las tarjetas. */
function ChipCuenta({ cuenta }: { cuenta: CuentaPerfil }) {
  const esLol = cuenta?.juego === 'lol';
  const { name, tag } = splitRiotId(cuenta?.riotId ?? '');
  return (
    <div className="flex items-center justify-between gap-2 rounded border border-gold-dark/40 bg-rift-950/60 px-2.5 py-1.5">
      <span className="flex min-w-0 items-center gap-2">
        <span
          className={`rounded px-1.5 py-0.5 font-display text-[9px] tracking-widest ${
            esLol ? 'bg-hextech/15 text-hextech-bright' : 'bg-red-500/15 text-red-300'
          }`}
        >
          {esLol ? 'LOL' : 'VALORANT'}
        </span>
        <span className="min-w-0 truncate text-xs text-parchment" title={cuenta?.riotId ?? ''}>
          {name}
          {tag ? <span className="text-mist">#{tag}</span> : null}
          {cuenta?.etiquetaCuenta === 'secundaria' ? (
            <span className="ml-1 text-[10px] text-gold">· Secundaria</span>
          ) : null}
        </span>
      </span>
      <span className="shrink-0 text-[11px] text-gold-light">{textoRangoCuenta(cuenta)}</span>
    </div>
  );
}

// ── Vista principal: listado de miembros ────────────────────────────────────

type FiltroJuego = 'todos' | 'lol' | 'valorant';

function VistaLista() {
  const [perfiles, setPerfiles] = useState<MiembroPerfil[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [intentos, setIntentos] = useState(0);
  const [busqueda, setBusqueda] = useState('');
  const [qActiva, setQActiva] = useState('');
  const [juego, setJuego] = useState<FiltroJuego>('todos');

  // Debounce de la caja de búsqueda (350 ms): evita martillar la API.
  useEffect(() => {
    const timer = setTimeout(() => setQActiva(busqueda.trim()), 350);
    return () => clearTimeout(timer);
  }, [busqueda]);

  useEffect(() => {
    let cancelado = false;
    setError(null);
    api
      .profiles({ q: qActiva || undefined, juego: juego === 'todos' ? undefined : juego })
      .then((respuesta) => {
        // Tolerante con la forma de la respuesta (array raíz u objeto
        // envoltorio; `api.profiles` ya normaliza) y con los campos de cada
        // miembro: ninguna forma parcial debe excepcionar el renderizado.
        if (!cancelado) {
          setPerfiles(
            (Array.isArray(respuesta) ? respuesta : []).map(normalizarMiembroPerfil),
          );
        }
      })
      .catch((err: unknown) => {
        if (!cancelado) {
          setPerfiles(null);
          setError(apiErrorMessage(err, 'No pudimos cargar los perfiles de la comunidad.'));
        }
      });
    return () => {
      cancelado = true;
    };
  }, [qActiva, juego, intentos]);

  const filtrosJuego: Array<{ clave: FiltroJuego; label: string }> = [
    { clave: 'todos', label: 'TODOS' },
    { clave: 'lol', label: 'LOL' },
    { clave: 'valorant', label: 'VALORANT' },
  ];

  return (
    <section className="animate-fade-up">
      <header className="mb-6">
        <h1 className="section-title">PERFILES · SCOUTING DE LA COMUNIDAD</h1>
        <p className="section-subtitle">
          Miembros de LIGOLEYEN con cuentas de LoL y VALORANT vinculadas: rangos, campeones y
          agentes en un solo lugar.
        </p>
      </header>

      {/* Buscador + filtros rápidos */}
      <div className="panel mb-6 flex flex-col gap-3 p-4 md:flex-row md:items-center">
        <input
          type="search"
          value={busqueda}
          onChange={(event) => setBusqueda(event.target.value)}
          placeholder="Buscar por nombre de Discord o Riot ID…"
          className="input-rift md:max-w-sm"
          aria-label="Buscar miembro"
        />
        <div className="flex gap-2" role="group" aria-label="Filtrar por juego">
          {filtrosJuego.map((filtro) => (
            <button
              key={filtro.clave}
              type="button"
              onClick={() => setJuego(filtro.clave)}
              className={`rounded border px-3 py-1.5 font-display text-[11px] tracking-[0.2em] transition ${
                juego === filtro.clave
                  ? 'border-gold bg-gold/20 text-gold-light shadow-goldglow'
                  : 'border-gold-dark/50 text-parchment-dim hover:border-gold hover:text-gold-light'
              }`}
              aria-pressed={juego === filtro.clave}
            >
              {filtro.label}
            </button>
          ))}
        </div>
        {perfiles ? (
          <span className="text-xs text-mist md:ml-auto">
            {perfiles.length} {perfiles.length === 1 ? 'miembro' : 'miembros'}
          </span>
        ) : null}
      </div>

      {error ? <AvisoError mensaje={error} onRetry={() => setIntentos((n) => n + 1)} /> : null}
      {!error && perfiles === null ? <Esqueleto /> : null}
      {!error && perfiles !== null && perfiles.length === 0 ? (
        <div className="panel p-8 text-center text-sm text-mist">
          No encontramos miembros con esos criterios. Prueba con otra búsqueda o quita el filtro
          de juego.
        </div>
      ) : null}
      {!error && perfiles !== null && perfiles.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {perfiles.map((miembro) => {
            // Guardas defensivas: `cuentas` puede venir ausente/null de un
            // backend parcial; `bio`/`avatarUrl`/`nombre` también se protegen.
            const cuentas = miembro.cuentas ?? [];
            const bio = miembro.bio ?? '';
            const avatarUrl = miembro.avatarUrl || discordDefaultAvatar(miembro.discordId);
            return (
              <a
                key={miembro.discordId}
                href={`/perfiles/${miembro.discordId}`}
                className="panel group block p-4 transition hover:border-gold hover:shadow-goldglow"
              >
                <div className="flex items-center gap-3">
                  <img
                    src={avatarUrl}
                    alt={`Avatar de ${miembro.nombre}`}
                    className="h-14 w-14 rounded-full ring-2 ring-gold-dark/80 transition group-hover:ring-gold"
                    loading="lazy"
                  />
                  <div className="min-w-0">
                    <p className="truncate font-display text-sm tracking-wide text-gold-light">
                      {miembro.nombre}
                    </p>
                    <p className="truncate text-[11px] text-mist">
                      {cuentas.length}{' '}
                      {cuentas.length === 1 ? 'cuenta vinculada' : 'cuentas vinculadas'}
                    </p>
                  </div>
                </div>
                {bio ? (
                  <p className="mt-3 line-clamp-2 text-xs italic text-parchment-dim" title={bio}>
                    “{bio}”
                  </p>
                ) : (
                  <p className="mt-3 text-xs italic text-mist/70">Sin descripción todavía…</p>
                )}
                <div className="mt-3 flex flex-col gap-1.5">
                  {cuentas.map((cuenta) => (
                    <ChipCuenta
                      key={`${cuenta?.clave ?? ''}:${cuenta?.riotId ?? ''}`}
                      cuenta={cuenta}
                    />
                  ))}
                </div>
              </a>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

// ── Vista de detalle: perfil completo de un miembro ─────────────────────────

/** Tarjetas visuales del Top 3 (campeones con arte de Data Dragon, agentes con retrato oficial). */
function TarjetasTop3({ top3 }: { top3: Top3Perfil | null }) {
  if (!top3) {
    return (
      <p className="text-sm text-mist">
        Top 3 no disponible: la consulta a las APIs oficiales falló; inténtalo de nuevo en unos
        minutos.
      </p>
    );
  }

  // Guardas defensivas: los arrays del Top 3 pueden venir ausentes/null.
  const entradas =
    top3.tipo === 'campeones'
      ? (top3.campeones ?? []).map((campeon) => ({
          clave: `campeon-${campeon.championId}`,
          nombre: campeon.nombre,
          detalle: `Nivel ${campeon.nivel} · ${campeon.puntos.toLocaleString('es-CO')} pts de maestría`,
          imageUrl: campeon.imageUrl,
        }))
      : (top3.agentes ?? []).map((agente) => ({
          clave: `agente-${agente.nombre}`,
          nombre: agente.nombre,
          detalle: `${agente.partidas} ${agente.partidas === 1 ? 'partida' : 'partidas'} jugadas`,
          imageUrl: agente.imageUrl,
        }));

  if (entradas.length === 0) {
    return (
      <p className="text-sm text-mist">
        Aún no hay registros de maestría/partidas guardados para esta cuenta.
      </p>
    );
  }

  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {entradas.map((entrada, indice) => (
        <div
          key={entrada.clave}
          className="relative overflow-hidden rounded-lg border border-gold-dark/60 bg-rift-950/70"
        >
          <span className="absolute left-2 top-2 z-10 rounded bg-rift-950/85 px-1.5 py-0.5 font-display text-[10px] tracking-widest text-gold-light">
            #{indice + 1}
          </span>
          {entrada.imageUrl ? (
            <img
              src={entrada.imageUrl}
              alt={`Arte oficial de ${entrada.nombre}`}
              className="aspect-square w-full object-cover"
              loading="lazy"
            />
          ) : (
            <div className="flex aspect-square w-full items-center justify-center bg-rift-800 text-3xl font-bold text-gold-dark">
              {entrada.nombre.charAt(0)}
            </div>
          )}
          <div className="p-3">
            <p className="truncate font-display text-sm tracking-wide text-gold-light">
              {entrada.nombre}
            </p>
            <p className="mt-0.5 truncate text-[11px] text-mist">{entrada.detalle}</p>
          </div>
        </div>
      ))}
    </div>
  );
}

/** Fila del historial con badge de victoria/derrota. */
function BadgeResultado({ won }: { won: boolean }) {
  return (
    <span
      className={`rounded px-2 py-0.5 font-display text-[10px] tracking-widest ${
        won ? 'bg-green-500/15 text-green-400' : 'bg-red-500/15 text-red-400'
      }`}
    >
      {won ? 'VICTORIA' : 'DERROTA'}
    </span>
  );
}

/** Historial paginado de la cuenta seleccionada (tabla + controles). */
function HistorialCuenta({
  historial,
  catalogo,
  onPagina,
}: {
  historial: HistorialPerfil;
  catalogo: ChampionCatalog | null;
  onPagina: (pagina: number) => void;
}) {
  const porClave = useCampeonesPorClave(catalogo);
  const esLol = historial?.juego === 'lol';
  // Guardas defensivas: el historial puede venir parcial de un backend antiguo.
  const partidas = (historial?.partidas ?? []) as PartidaLoLPPerfil[] | PartidaValorantPerfil[];
  const total = historial?.total ?? 0;
  const paginaActual = historial?.pagina ?? 1;
  const totalPaginas = historial?.totalPaginas ?? 1;

  return (
    <div className="panel overflow-hidden">
      <div className="panel-header flex items-center justify-between">
        <h3 className="font-display text-sm tracking-[0.2em] text-gold-light">
          HISTORIAL DE PARTIDAS GUARDADAS
        </h3>
        <span className="text-[11px] text-mist">
          {total} {total === 1 ? 'partida' : 'partidas'} en Neon
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] text-left text-xs">
          <thead>
            <tr className="border-b border-gold-dark/40 text-[10px] uppercase tracking-widest text-mist">
              <th className="px-4 py-2">Fecha</th>
              {esLol ? (
                <>
                  <th className="px-4 py-2">Campeón</th>
                  <th className="px-4 py-2">Cola</th>
                </>
              ) : (
                <>
                  <th className="px-4 py-2">Mapa</th>
                  <th className="px-4 py-2">Modo</th>
                  <th className="px-4 py-2">Agente</th>
                  <th className="px-4 py-2">K/D/A</th>
                  <th className="px-4 py-2">ACS</th>
                </>
              )}
              <th className="px-4 py-2">Resultado</th>
            </tr>
          </thead>
          <tbody>
            {partidas.length === 0 ? (
              <tr>
                <td colSpan={esLol ? 4 : 7} className="px-4 py-6 text-center text-mist">
                  No hay partidas guardadas de esta cuenta todavía.
                </td>
              </tr>
            ) : (
              partidas.map((partida) => {
                if (esLol) {
                  const fila = partida as PartidaLoLPPerfil;
                  const champion =
                    fila.championId !== null ? porClave.get(String(fila.championId)) : undefined;
                  return (
                    <tr key={fila.matchId} className="border-b border-rift-800/60 hover:bg-rift-850/40">
                      <td className="px-4 py-2 text-mist">
                        {fila.playedAt ? formatDateTime(new Date(fila.playedAt).toISOString()) : '—'}
                      </td>
                      <td className="px-4 py-2">
                        <span className="flex items-center gap-2">
                          {champion?.iconUrl ? (
                            <img
                              src={champion.iconUrl}
                              alt=""
                              className="h-6 w-6 rounded"
                              loading="lazy"
                            />
                          ) : null}
                          <span className="text-parchment">
                            {fila.championNombre ??
                              (fila.championId !== null ? `Campeón #${fila.championId}` : '—')}
                          </span>
                        </span>
                      </td>
                      <td className="px-4 py-2 text-mist">
                        {fila.queueId !== null ? COLAS_LOL[fila.queueId] ?? `Cola ${fila.queueId}` : '—'}
                      </td>
                      <td className="px-4 py-2">
                        <BadgeResultado won={fila.win} />
                      </td>
                    </tr>
                  );
                }
                const fila = partida as PartidaValorantPerfil;
                return (
                  <tr key={fila.matchId} className="border-b border-rift-800/60 hover:bg-rift-850/40">
                    <td className="px-4 py-2 text-mist">
                      {fila.playedAt ? formatDateTime(new Date(fila.playedAt).toISOString()) : '—'}
                    </td>
                    <td className="px-4 py-2 text-parchment">{fila.map}</td>
                    <td className="px-4 py-2 text-mist">{fila.mode}</td>
                    <td className="px-4 py-2 text-parchment">{fila.agent}</td>
                    <td className="px-4 py-2 text-mist">
                      {fila.kills}/{fila.deaths}/{fila.assists}
                    </td>
                    <td className="px-4 py-2 text-mist">{Math.round(fila.acs)}</td>
                    <td className="px-4 py-2">
                      <BadgeResultado won={fila.won} />
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {/* Paginación */}
      <div className="flex items-center justify-between border-t border-gold-dark/40 px-4 py-2">
        <button
          type="button"
          className="btn-ghost px-3 py-1 text-[11px]"
          disabled={paginaActual <= 1}
          onClick={() => onPagina(paginaActual - 1)}
        >
          ← Anterior
        </button>
        <span className="text-[11px] text-mist">
          Página {paginaActual} de {totalPaginas}
        </span>
        <button
          type="button"
          className="btn-ghost px-3 py-1 text-[11px]"
          disabled={paginaActual >= totalPaginas}
          onClick={() => onPagina(paginaActual + 1)}
        >
          Siguiente →
        </button>
      </div>
    </div>
  );
}

/** Formulario de edición de la descripción (solo el dueño autenticado). */
function EditorBio({
  bioActual,
  onGuardado,
}: {
  bioActual: string | null;
  onGuardado: (bio: string | null) => void;
}) {
  const [borrador, setBorrador] = useState(bioActual ?? '');
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const guardar = async () => {
    setGuardando(true);
    setError(null);
    try {
      const texto = borrador.trim();
      const respuesta = await api.updateProfileBio(texto ? texto : null);
      onGuardado(respuesta.bio);
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'No pudimos guardar tu descripción. Inténtalo de nuevo.'));
    } finally {
      setGuardando(false);
    }
  };

  return (
    <div className="mt-3 rounded border border-hextech/40 bg-rift-950/70 p-3">
      <textarea
        value={borrador}
        onChange={(event) => setBorrador(event.target.value)}
        rows={3}
        maxLength={2000}
        placeholder="Cuéntale a la comunidad quién eres, a qué juegas y tu horario…"
        className="input-rift resize-y text-sm"
        aria-label="Descripción del perfil"
      />
      <div className="mt-2 flex items-center justify-between gap-3">
        <p className="text-[10px] text-mist">
          Máx. {BIO_MAX_CHARS} caracteres tras el saneado (sin menciones, enlaces ni formatos).
          También puedes usar <code className="text-gold">/perfil-bio</code> en Discord.
        </p>
        <div className="flex shrink-0 gap-2">
          <button type="button" className="btn-gold px-3 py-1.5 text-[11px]" disabled={guardando} onClick={() => void guardar()}>
            {guardando ? 'Guardando…' : 'Guardar'}
          </button>
          <button
            type="button"
            className="btn-ghost px-3 py-1.5 text-[11px]"
            disabled={guardando}
            onClick={() => onGuardado(bioActual)}
          >
            Cancelar
          </button>
        </div>
      </div>
      {error ? <p className="mt-2 text-xs text-red-300">{error}</p> : null}
    </div>
  );
}

/** Selector de cuentas vinculadas (principal y secundarias) del perfil. */
function SelectorCuentas({
  cuentas,
  seleccionada,
  onSeleccionar,
}: {
  cuentas: CuentaPerfilDetalle[];
  seleccionada: string;
  onSeleccionar: (clave: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2" role="tablist" aria-label="Cuentas vinculadas">
      {cuentas.map((cuenta) => {
        const activa = cuenta?.clave === seleccionada;
        const { name } = splitRiotId(cuenta?.riotId ?? '');
        return (
          <button
            key={cuenta.clave}
            type="button"
            role="tab"
            aria-selected={activa}
            onClick={() => onSeleccionar(cuenta.clave)}
            className={`rounded border px-3 py-2 text-left transition ${
              activa
                ? 'border-gold bg-gold/15 shadow-goldglow'
                : 'border-gold-dark/50 hover:border-gold/70'
            }`}
          >
            <span className="flex items-center gap-2">
              <span
                className={`rounded px-1.5 py-0.5 font-display text-[9px] tracking-widest ${
                  cuenta.juego === 'lol'
                    ? 'bg-hextech/15 text-hextech-bright'
                    : 'bg-red-500/15 text-red-300'
                }`}
              >
                {cuenta.juego === 'lol' ? 'LOL' : 'VALORANT'}
              </span>
              <span className="text-xs text-parchment">
                {name}
                {cuenta.etiquetaCuenta === 'secundaria' ? (
                  <span className="ml-1 text-[10px] text-gold">· Secundaria</span>
                ) : null}
              </span>
            </span>
            <span className="mt-1 block text-[10px] text-mist">{textoRangoCuenta(cuenta)}</span>
          </button>
        );
      })}
    </div>
  );
}

function VistaDetalle({ discordId }: { discordId: string }) {
  const { isAuthenticated, me } = useAuth();
  const catalogo = useCatalogoCampeones();
  const [detalle, setDetalle] = useState<PerfilDetalleResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [intentos, setIntentos] = useState(0);
  const [cuenta, setCuenta] = useState<string | null>(null);
  const [pagina, setPagina] = useState(1);
  const [editandoBio, setEditandoBio] = useState(false);

  // Al cambiar de miembro se resetean el selector de cuenta y la paginación.
  useEffect(() => {
    setCuenta(null);
    setPagina(1);
    setEditandoBio(false);
  }, [discordId]);

  useEffect(() => {
    let cancelado = false;
    setError(null);
    api
      .profile(discordId, { cuenta: cuenta ?? undefined, pagina })
      .then((respuesta) => {
        if (!cancelado) setDetalle(respuesta);
      })
      .catch((err: unknown) => {
        if (!cancelado) {
          setDetalle(null);
          setError(apiErrorMessage(err, 'No pudimos cargar este perfil.'));
        }
      });
    return () => {
      cancelado = true;
    };
  }, [discordId, cuenta, pagina, intentos]);

  const esDuenio = isAuthenticated && me?.user?.id === discordId;
  // Guardas defensivas del detalle: el backend puede responder sin `usuario`,
  // con `cuentas` ausente o sin `cuentaSeleccionada`; ninguna forma parcial
  // debe excepcionar el renderizado (pantalla negra).
  const cuentas = detalle?.cuentas ?? [];
  const claveSeleccionada = detalle?.cuentaSeleccionada ?? cuentas[0]?.clave ?? '';
  const cuentaSeleccionada = cuentas.find((item) => item?.clave === claveSeleccionada) ?? null;
  const nombreUsuario = detalle?.usuario?.nombre ?? 'Miembro';
  const avatarUsuario = detalle?.usuario?.avatarUrl || discordDefaultAvatar(discordId);

  return (
    <section className="animate-fade-up">
      <a
        href="/perfiles"
        className="mb-4 inline-flex items-center gap-1 text-xs tracking-widest text-mist transition hover:text-gold-light"
      >
        ← VOLVER AL LISTADO DE PERFILES
      </a>

      {error ? <AvisoError mensaje={error} onRetry={() => setIntentos((n) => n + 1)} /> : null}
      {!error && detalle === null ? <Esqueleto filas={2} /> : null}

      {!error && detalle ? (
        <div className="flex flex-col gap-6">
          {/* Cabecera: avatar, nombre y descripción general */}
          <header className="panel p-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
              <img
                src={avatarUsuario}
                alt={`Avatar de ${nombreUsuario}`}
                className="h-20 w-20 rounded-full ring-2 ring-gold"
              />
              <div className="min-w-0 flex-1">
                <h1 className="section-title truncate">{nombreUsuario}</h1>
                {detalle.bio ? (
                  <p className="mt-2 text-sm italic text-parchment-dim">“{detalle.bio}”</p>
                ) : (
                  <p className="mt-2 text-sm italic text-mist/70">
                    Este miembro todavía no tiene descripción.
                  </p>
                )}
                {esDuenio ? (
                  editandoBio ? (
                    <EditorBio
                      bioActual={detalle.bio ?? null}
                      onGuardado={(bio) => {
                        setDetalle((actual) => (actual ? { ...actual, bio } : actual));
                        setEditandoBio(false);
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="btn-hextech mt-3 px-3 py-1.5 text-[11px]"
                      onClick={() => setEditandoBio(true)}
                    >
                      ✏️ Editar mi descripción
                    </button>
                  )
                ) : (
                  <p className="mt-2 text-[11px] text-mist">
                    ¿Es tu perfil? Edítalo con <code className="text-gold">/perfil-bio</code> en
                    Discord o inicia sesión para cambiarlo desde el portal.
                  </p>
                )}
              </div>
            </div>
          </header>

          {/* Selector de cuentas vinculadas */}
          <div className="panel p-4">
            <h2 className="mb-3 font-display text-sm tracking-[0.2em] text-gold-light">
              CUENTAS VINCULADAS
            </h2>
            {cuentas.length === 0 ? (
              <p className="text-sm text-mist">
                Este perfil todavía no tiene cuentas de Riot vinculadas.
              </p>
            ) : (
              <SelectorCuentas
                cuentas={cuentas}
                seleccionada={claveSeleccionada}
                onSeleccionar={(clave) => {
                  setCuenta(clave);
                  setPagina(1);
                }}
              />
            )}
          </div>

          {/* Top 3 de la cuenta seleccionada */}
          {cuentaSeleccionada ? (
            <div className="panel p-4">
              <h2 className="mb-1 font-display text-sm tracking-[0.2em] text-gold-light">
                {cuentaSeleccionada.juego === 'lol'
                  ? 'TOP 3 CAMPEONES POR MAESTRÍA'
                  : 'TOP 3 AGENTES MÁS JUGADOS'}
              </h2>
              <p className="mb-4 text-[11px] text-mist">
                {cuentaSeleccionada.juego === 'lol'
                  ? `Maestría oficial de ${splitRiotId(cuentaSeleccionada.riotId ?? '').name} vía champion-mastery/v4 · arte de Data Dragon.`
                  : `Partidas guardadas en Neon de ${splitRiotId(cuentaSeleccionada.riotId ?? '').name} · retratos oficiales de valorant-api.com.`}
              </p>
              <TarjetasTop3 top3={cuentaSeleccionada.top3 ?? null} />
            </div>
          ) : null}

          {/* Historial paginado de la cuenta seleccionada */}
          {cuentaSeleccionada?.historial ? (
            <HistorialCuenta
              historial={cuentaSeleccionada.historial}
              catalogo={catalogo}
              onPagina={(nueva) => setPagina(nueva)}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Punto de entrada de la sección: listado (`/perfiles`) o detalle por ruta. */
export default function PerfilesView({ ruta }: { ruta: RutaPerfiles }) {
  if (ruta.tipo === 'detalle') return <VistaDetalle discordId={ruta.discordId} />;
  return <VistaLista />;
}