import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import { useAuth } from '../auth';
import {
  findChampion,
  loadChampionCatalog,
  normalizeLookup,
  type ChampionCatalog,
  type ChampionEntry,
} from '../lib/champions';
import { formatDateTime } from '../lib/format';
import type { ClashCurrentResponse, ClashRole, ClashSlot } from '../types';

const ROLES: Array<{ role: ClashRole; label: string; emoji: string; sub: string }> = [
  { role: 'TOP', label: 'TOP', emoji: '⚔️', sub: 'Supremacía' },
  { role: 'JUNGLE', label: 'JUNGLE', emoji: '🌲', sub: 'Sigilo' },
  { role: 'MIDDLE', label: 'MIDDLE', emoji: '🔥', sub: 'Magia' },
  { role: 'BOTTOM', label: 'BOTTOM', emoji: '🏹', sub: 'Precisión' },
  { role: 'UTILITY', label: 'UTILITY', emoji: '🛡️', sub: 'Apooyo' },
];

/** Máximo de reintentos de sondeo del póster 5/5 (fire-and-forget en backend). */
const MAX_POSTER_POLLS = 30;

interface BannerCardProps {
  meta: (typeof ROLES)[number];
  slot: ClashSlot | null;
  isCaptain: boolean;
  isRosterConfirmed: boolean;
  isMine: boolean;
  isAuthenticated: boolean;
  catalog: ChampionCatalog | null;
  onAct: (role: ClashRole) => void;
  onLogin: () => void;
}

/** Estandarte vertical de una línea (TOP/JUNGLE/MIDDLE/BOTTOM/UTILITY). */
function BannerCard({
  meta,
  slot,
  isCaptain,
  isRosterConfirmed,
  isMine,
  isAuthenticated,
  catalog,
  onAct,
  onLogin,
}: BannerCardProps) {
  const champion = findChampion(catalog, slot?.championName ?? null);

  return (
    <div
      className={`panel relative flex min-h-[430px] flex-col items-center gap-4 p-5 transition ${
        isCaptain
          ? 'z-10 animate-glow-pulse border-gold/80 lg:-translate-y-3 lg:scale-[1.03]'
          : ''
      }`}
    >
      {isCaptain && (
        <div className="absolute -top-4 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-gold bg-rift-950 px-3 py-1 font-display text-[10px] tracking-[0.3em] text-gold-light shadow-goldglow">
          👑 CAPITÁN
        </div>
      )}

      <div className="text-center leading-tight">
        <div className="font-display text-lg font-bold tracking-[0.25em] text-gold-light">
          {meta.emoji} {meta.label}
        </div>
        <div className="mt-0.5 text-[9px] uppercase tracking-[0.4em] text-hextech/80">
          {meta.sub}
        </div>
      </div>

      {/* Retrato circular del campeón (Data Dragon) */}
      <div
        className={`flex h-28 w-28 items-center justify-center overflow-hidden rounded-full ${
          slot
            ? 'border-4 border-gold/80 shadow-goldglow'
            : 'border-2 border-dashed border-gold-dark/70'
        }`}
      >
        {champion ? (
          <img
            src={champion.iconUrl}
            alt={champion.name}
            loading="lazy"
            className="h-full w-full object-cover"
          />
        ) : (
          <span className="font-display text-4xl text-gold-dark">?</span>
        )}
      </div>

      <div className="text-center leading-tight">
        <div className="max-w-[180px] truncate font-semibold text-parchment">
          {slot ? slot.riotId : 'Línea libre'}
        </div>
        <div className="mt-1 text-xs text-mist">
          {slot ? slot.rank : 'Esperando invocador…'}
        </div>
        {slot?.championName && (
          <div className="mt-1 text-xs text-hextech">✨ {slot.championName}</div>
        )}
      </div>

      <div className="mt-auto flex w-full flex-col items-center gap-2">
        {slot ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-gold bg-gold/15 px-3 py-1 font-display text-[10px] tracking-[0.25em] text-gold-light">
            ✓ CONFIRMADO
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full border border-hextech/50 bg-hextech/10 px-3 py-1 font-display text-[10px] tracking-[0.25em] text-hextech-bright">
            EN ABIERTO
          </span>
        )}

        {!isRosterConfirmed && isAuthenticated && (
          <button
            type="button"
            className={isMine ? 'btn-hextech w-full' : 'btn-gold w-full'}
            onClick={() => onAct(meta.role)}
          >
            {isMine ? '🔄 Cambiar campeón' : '⚔️ Confirmar mi línea'}
          </button>
        )}
        {!isRosterConfirmed && !isAuthenticated && (
          <button type="button" className="btn-ghost w-full" onClick={onLogin}>
            Entrar para confirmar
          </button>
        )}
      </div>
    </div>
  );
}

export default function ClashView() {
  const { isAuthenticated, isLinked, me, login } = useAuth();
  const [data, setData] = useState<ClashCurrentResponse | null>(null);
  const [catalog, setCatalog] = useState<ChampionCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionOk, setActionOk] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [modalRole, setModalRole] = useState<ClashRole | null>(null);
  const [selectedChampion, setSelectedChampion] = useState<ChampionEntry | null>(null);
  const [championQuery, setChampionQuery] = useState('');
  const [resetting, setResetting] = useState(false);
  const posterPolls = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await api.clashCurrent());
    } catch (err) {
      setError(apiErrorMessage(err, 'No pudimos cargar el roster de Clash.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    loadChampionCatalog()
      .then(setCatalog)
      .catch(() => setCatalog(null));
  }, []);

  // El póster 5/5 se genera fire-and-forget tras la confirmación: se sondea
  // cada 8 s (con tope) mientras `status === 'confirmed'` y falte poster_url.
  const needsPoster =
    data?.roster.status === 'confirmed' && data?.roster.posterUrl == null;
  useEffect(() => {
    if (!needsPoster) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      posterPolls.current += 1;
      if (posterPolls.current > MAX_POSTER_POLLS) {
        window.clearInterval(timer);
        return;
      }
      void api
        .clashCurrent()
        .then((fresh) => {
          if (!cancelled) setData(fresh);
        })
        .catch(() => undefined);
    }, 8000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [needsPoster]);

  const myDiscordId = me?.user?.id ?? null;
  const roster = data?.roster ?? null;
  const isConfirmed = roster?.status === 'confirmed';

  const filteredChampions = useMemo(() => {
    if (!catalog) return [];
    const query = normalizeLookup(championQuery);
    if (!query) return catalog.champions;
    return catalog.champions.filter(
      (entry) =>
        normalizeLookup(entry.name).includes(query) ||
        (entry.alias ? normalizeLookup(entry.alias).includes(query) : false),
    );
  }, [catalog, championQuery]);

  const openPicker = (role: ClashRole) => {
    setModalRole(role);
    setSelectedChampion(null);
    setChampionQuery('');
    setActionError(null);
  };

  const confirmLine = async () => {
    if (!modalRole || !selectedChampion) return;
    setActionError(null);
    try {
      const result = await api.clashConfirm(modalRole, selectedChampion.name);
      // Refresco completo: el roster viene actualizado y los `inSlot` de
      // miembros también (por si alguien más ocupó una línea mientras).
      try {
        setData(await api.clashCurrent());
      } catch {
        setData((current) =>
          current ? { ...current, roster: result.roster } : current,
        );
      }
      setModalRole(null);
      setActionOk(
        result.completed
          ? '🛡️ ¡Escuadra 5/5 confirmada! Generando póster y anuncio para #clash-torneos…'
          : `✅ Línea ${modalRole} confirmada con ${selectedChampion.name}.`,
      );
      window.setTimeout(() => setActionOk(null), 7000);
    } catch (err) {
      setActionError(
        apiErrorMessage(err, 'No pudimos confirmar tu línea. Inténtalo de nuevo.'),
      );
    }
  };

  const resetClash = async () => {
    if (
      !window.confirm(
        '¿Reiniciar el Clash? Los 5 estandartes quedarán libres para preparar el siguiente torneo.',
      )
    ) {
      return;
    }
    setResetting(true);
    setActionError(null);
    try {
      await api.clashReset();
      await load();
      setActionOk('♻️ Clash reiniciado: los estandartes están libres de nuevo.');
      window.setTimeout(() => setActionOk(null), 7000);
    } catch (err) {
      setActionError(apiErrorMessage(err, 'No pudimos reiniciar el Clash.'));
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="animate-fade-up space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="section-title">LOS 5 ESTANDARTES DE CLASH</h1>
          <p className="section-subtitle">
            {roster
              ? `${roster.title}${roster.scheduledLabel ? ` · ${roster.scheduledLabel}` : ''} · actualizado ${formatDateTime(roster.updatedAt)}`
              : 'Sala de Clash del portal'}
          </p>
        </div>
        {roster && (
          <span
            className={`rounded-full border px-4 py-1.5 font-display text-xs tracking-[0.25em] ${
              isConfirmed
                ? 'border-gold bg-gold/15 text-gold-light'
                : 'border-hextech/60 bg-hextech/10 text-hextech-bright'
            }`}
          >
            {isConfirmed ? 'CONFIRMADO 5/5' : 'RECLUTANDO'}
          </span>
        )}
      </div>

      {isAuthenticated && !isLinked && (
        <p className="rounded border border-gold-dark/60 bg-gold/5 px-4 py-2 text-sm text-gold-light">
          ⚠️ Tu cuenta de Discord no tiene Riot vinculada: usa <code className="text-hextech">/vincular</code> en
          Discord antes de confirmar un estandarte.
        </p>
      )}

      {actionOk && (
        <p className="rounded border border-hextech/40 bg-hextech/10 px-4 py-2 text-sm text-hextech-bright" role="status">
          {actionOk}
        </p>
      )}
      {actionError && (
        <p className="rounded border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-300" role="alert">
          ⚠️ {actionError}
        </p>
      )}

      {/* ── Banner 5/5 confirmado ───────────────────────────────────────── */}
      {isConfirmed && roster && (
        <section className="panel overflow-hidden border-gold/70">
          <div className="border-b border-gold-dark/50 bg-gradient-to-r from-gold/15 via-hextech/10 to-gold/15 px-6 py-5 text-center">
            <div className="font-display text-2xl font-bold tracking-[0.2em] text-gold-light">
              🛡️ ESCUADRA 5/5 CONFIRMADA
            </div>
            <div className="mt-1 text-sm text-hextech-bright">
              Anuncio enviado a #clash-torneos
            </div>
            <button
              type="button"
              className="btn-ghost mt-4"
              onClick={() => void resetClash()}
              disabled={resetting || !isAuthenticated}
              title={isAuthenticated ? undefined : 'Requiere sesión iniciada'}
            >
              {resetting ? 'Reiniciando…' : '♻️ Reiniciar Clash'}
            </button>
          </div>
          {roster.posterUrl ? (
            <div className="p-4">
              <img
                src={roster.posterUrl}
                alt="Póster grupal de la escuadra 5/5"
                className="mx-auto max-h-[440px] w-auto rounded border border-gold-dark/60 object-contain shadow-goldglow"
              />
              <p className="mt-2 text-center text-xs text-mist">
                Póster generado por la IA de LIGOLEYEN (Cloudinary · ligoleyen/squads)
              </p>
            </div>
          ) : (
            <p className="px-6 py-4 text-center text-sm text-mist">
              Forjando el póster de la escuadra… se mostrará aquí en cuanto esté listo (se
              actualiza solo).
            </p>
          )}
        </section>
      )}

      {error && (
        <div className="panel border-red-500/40 p-6 text-center text-sm text-red-300">
          ⚠️ {error}
        </div>
      )}

      {loading && !error && (
        <div className="panel p-10 text-center text-sm text-mist">
          Desplegando los estandartes…
        </div>
      )}

      {/* ── Los 5 estandartes ───────────────────────────────────────────── */}
      {roster && !loading && (
        <div className="grid grid-cols-1 gap-4 pt-4 sm:grid-cols-2 lg:grid-cols-5">
          {ROLES.map((meta) => (
            <BannerCard
              key={meta.role}
              meta={meta}
              slot={roster.slots[meta.role]}
              isCaptain={meta.role === 'MIDDLE'}
              isRosterConfirmed={isConfirmed}
              isMine={Boolean(myDiscordId && roster.slots[meta.role]?.discordId === myDiscordId)}
              isAuthenticated={isAuthenticated}
              catalog={catalog}
              onAct={openPicker}
              onLogin={login}
            />
          ))}
        </div>
      )}

      {/* ── Jugadores vinculados ────────────────────────────────────────── */}
      {data && data.members.length > 0 && (
        <section className="panel p-4">
          <h3 className="font-display text-sm tracking-[0.3em] text-gold">
            JUGADORES VINCULADOS
          </h3>
          <div className="mt-3 flex flex-wrap gap-2">
            {data.members.map((member) => (
              <span
                key={member.discordId}
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs ${
                  member.inSlot
                    ? 'border-gold/60 bg-gold/10 text-gold-light'
                    : 'border-gold-dark/50 text-parchment-dim'
                }`}
              >
                ⚔️ {member.riotId}
                <span className="text-mist">· {member.rankText}</span>
                {member.inSlot && <span className="text-hextech">· {member.inSlot}</span>}
              </span>
            ))}
          </div>
        </section>
      )}

      {/* ── Modal: selección de campeón ─────────────────────────────────── */}
      {modalRole && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-rift-950/85 p-4 backdrop-blur-sm"
          onClick={() => setModalRole(null)}
          role="dialog"
          aria-modal="true"
          aria-label={`Elegir campeón para ${modalRole}`}
        >
          <div
            className="panel flex max-h-[85vh] w-full max-w-3xl flex-col p-5"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="flex items-center justify-between gap-3">
              <h3 className="font-display text-xl tracking-wider text-gold-light">
                Elige tu campeón — {modalRole}
              </h3>
              <button
                type="button"
                className="rounded px-2 text-mist transition hover:text-parchment"
                onClick={() => setModalRole(null)}
                aria-label="Cerrar"
              >
                ✕
              </button>
            </header>

            <input
              className="input-rift mt-4"
              placeholder="Buscar campeón… (p. ej. Garen, Kai'Sa, Wukong)"
              value={championQuery}
              onChange={(event) => setChampionQuery(event.target.value)}
              autoFocus
            />

            <div className="mt-4 grid flex-1 grid-cols-4 gap-2 overflow-y-auto pr-1 sm:grid-cols-6 md:grid-cols-8">
              {filteredChampions.length === 0 && (
                <p className="col-span-full py-6 text-center text-sm text-mist">
                  Ningún campeón coincide con la búsqueda.
                </p>
              )}
              {filteredChampions.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => setSelectedChampion(entry)}
                  className={`group flex flex-col items-center gap-1 rounded border p-2 transition ${
                    selectedChampion?.id === entry.id
                      ? 'border-hextech bg-hextech/10 shadow-hextech'
                      : 'border-transparent hover:border-gold-dark'
                  }`}
                  title={entry.alias ? `${entry.name} (${entry.alias})` : entry.name}
                >
                  <img
                    src={entry.iconUrl}
                    alt={entry.name}
                    loading="lazy"
                    className="h-12 w-12 rounded-full border border-gold-dark/60 object-cover"
                  />
                  <span className="w-full truncate text-center text-[10px] text-parchment-dim group-hover:text-parchment">
                    {entry.name}
                  </span>
                </button>
              ))}
            </div>

            <footer className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-gold-dark/40 pt-4">
              <span className="text-sm text-mist">
                {selectedChampion
                  ? `Campeón elegido: ${selectedChampion.name}`
                  : 'Selecciona un campeón…'}
              </span>
              <div className="flex gap-2">
                <button type="button" className="btn-ghost" onClick={() => setModalRole(null)}>
                  Cancelar
                </button>
                <button
                  type="button"
                  className="btn-gold"
                  disabled={!selectedChampion}
                  onClick={() => void confirmLine()}
                >
                  ⚔️ Confirmar mi línea
                </button>
              </div>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}