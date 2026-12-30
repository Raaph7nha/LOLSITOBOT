import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import { useAuth } from '../auth';
import { findChampion, loadChampionCatalog, type ChampionCatalog } from '../lib/champions';
import {
  discordDefaultAvatar,
  formatDateTime,
  sanitizeMentions,
  splitRiotId,
  tierLabel,
  tierTextClass,
  triggerMeta,
} from '../lib/format';
import { compareByQueue, compareRank } from '../lib/rank';
import type {
  LeaderboardEntry,
  LeaderboardResponse,
  PostsResponse,
  RankInfo,
  StreakInfo,
} from '../types';

type LeaderboardFilter = 'all' | 'solo' | 'flex' | 'worstStreak';

const FILTERS: Array<{ key: LeaderboardFilter; label: string }> = [
  { key: 'all', label: 'Todos' },
  { key: 'solo', label: 'SoloQ LP' },
  { key: 'flex', label: 'Flex LP' },
  { key: 'worstStreak', label: 'Peor Racha de Derrotas' },
];

/**
 * Ordena las filas según el filtro activo. Cada pestaña usa SU cola con el
 * comparador Elo real (`compareRank`: tier → división → LP, en inglés o
 * español) y desempate por winrate/partidas:
 * - `all`: mejor Elo combinando SoloQ y Flex (ambas columnas siguen visibles).
 * - `solo`: estrictamente por el rango/LP de SoloQ.
 * - `flex`: estrictamente por el rango/LP de Flex (no por SoloQ ni por LP suelto).
 * - `worstStreak`: mayor racha de derrotas primero.
 */
function sortEntries(entries: LeaderboardEntry[], filter: LeaderboardFilter): LeaderboardEntry[] {
  const copy = [...entries];
  const byName = (a: LeaderboardEntry, b: LeaderboardEntry) =>
    a.riotId.localeCompare(b.riotId, 'es');

  if (filter === 'all') {
    copy.sort((a, b) => {
      const bestA = Math.max(compareRank(a.solo), compareRank(a.flex));
      const bestB = Math.max(compareRank(b.solo), compareRank(b.flex));
      if (bestA !== bestB) return bestB - bestA;
      return byName(a, b);
    });
    return copy;
  }

  if (filter === 'solo') {
    copy.sort((a, b) =>
      compareByQueue({ rank: a.solo, riotId: a.riotId }, { rank: b.solo, riotId: b.riotId }),
    );
    return copy;
  }

  if (filter === 'flex') {
    copy.sort((a, b) =>
      compareByQueue({ rank: a.flex, riotId: a.riotId }, { rank: b.flex, riotId: b.riotId }),
    );
    return copy;
  }

  // worstStreak: más derrotas consecutivas primero.
  const lossCount = (entry: LeaderboardEntry) =>
    entry.streak?.kind === 'loss' ? entry.streak.count : -1;
  copy.sort((a, b) => lossCount(b) - lossCount(a) || byName(a, b));
  return copy;
}

/**
 * Cabecera de columna con indicador sutil del filtro de orden activo: la
 * columna por la que se ordena se resalta en dorado con `▾`, dejando claro
 * que ambas columnas (SoloQ y Flex) siguen visibles.
 */
function SortHeader({ label, active }: { label: string; active: boolean }) {
  return (
    <th
      className={`px-4 py-3 font-semibold transition ${
        active
          ? 'text-gold-light underline decoration-gold/70 decoration-2 underline-offset-4'
          : ''
      }`}
      aria-sort={active ? 'descending' : undefined}
    >
      {label}
      {active && (
        <span className="ml-1 text-hextech" title="Columna por la que se ordena el ranking">
          ▾
        </span>
      )}
    </th>
  );
}

function RankCell({ rank, queue }: { rank: RankInfo | null; queue: string }) {
  if (!rank) {
    return <span className="text-xs text-mist">Sin clasificar</span>;
  }
  const division = rank.division ? ` ${rank.division}` : '';
  return (
    <div className="flex flex-col leading-tight">
      <span className={`text-sm font-bold ${tierTextClass(rank.tier)}`}>
        {tierLabel(rank.tier)}
        {division}
      </span>
      <span className="text-[11px] text-mist">
        {queue} · {rank.leaguePoints} LP · {rank.wins}V/{rank.losses}D
      </span>
    </div>
  );
}

function StreakBadge({ streak }: { streak: StreakInfo | null }) {
  if (!streak) return <span className="text-xs text-mist">—</span>;
  const win = streak.kind === 'win';
  return (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-bold ${
        win
          ? 'border-green-500/50 bg-green-500/10 text-green-400'
          : 'border-red-500/50 bg-red-500/10 text-red-400'
      }`}
      title={win ? 'Racha de victorias' : 'Racha de derrotas'}
    >
      {win ? '▲' : '▼'} {streak.count} {win ? 'V' : 'D'}
    </span>
  );
}

function ChampionCell({
  catalog,
  championName,
}: {
  catalog: ChampionCatalog | null;
  championName: string | null;
}) {
  const champion = findChampion(catalog, championName);
  if (!championName) return <span className="text-xs text-mist">—</span>;
  return (
    <div className="flex items-center gap-2">
      {champion ? (
        <img
          src={champion.iconUrl}
          alt={champion.name}
          loading="lazy"
          className="h-8 w-8 rounded-full border border-gold-dark/60 object-cover"
        />
      ) : (
        <span className="flex h-8 w-8 items-center justify-center rounded-full border border-gold-dark/50 bg-rift-850 text-xs text-gold-dark">
          ?
        </span>
      )}
      <span className="max-w-[110px] truncate text-xs text-parchment-dim">{championName}</span>
    </div>
  );
}

export default function PortalView() {
  const { isAuthenticated } = useAuth();
  const [leaderboard, setLeaderboard] = useState<LeaderboardResponse | null>(null);
  const [posts, setPosts] = useState<PostsResponse | null>(null);
  const [catalog, setCatalog] = useState<ChampionCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<LeaderboardFilter>('all');
  const [publishState, setPublishState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [publishMessage, setPublishMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [board, feed] = await Promise.all([api.leaderboard(), api.posts()]);
      setLeaderboard(board);
      setPosts(feed);
    } catch (err) {
      setError(apiErrorMessage(err, 'No pudimos cargar el portal. ¿Está desplegado el backend?'));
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

  const entries = useMemo(
    () => (leaderboard ? sortEntries(leaderboard.entries, filter) : []),
    [leaderboard, filter],
  );

  const publish = async () => {
    setPublishState('sending');
    setPublishMessage(null);
    try {
      await api.publishRanking();
      setPublishState('sent');
      setPublishMessage({
        ok: true,
        text: '✅ Ranking publicado en #chat-ligoleyen.',
      });
      window.setTimeout(() => setPublishState('idle'), 6000);
    } catch (err) {
      setPublishState('idle');
      setPublishMessage({
        ok: false,
        text: apiErrorMessage(
          err,
          'No pudimos publicar el ranking. Revisa que tu cuenta esté vinculada.',
        ),
      });
    }
  };

  return (
    <div className="animate-fade-up space-y-10">
      {/* ── Leaderboard ─────────────────────────────────────────────────── */}
      <section>
        <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="section-title">RANKING DE LA GRIETA</h1>
            <p className="section-subtitle">
              Todos los invocadores vinculados de LIGOLEYEN
              {leaderboard ? ` · actualizado ${formatDateTime(leaderboard.updatedAt)}` : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="btn-ghost" onClick={() => void load()}>
              ⟳ Actualizar
            </button>
            {isAuthenticated && (
              <button
                type="button"
                className="btn-gold"
                onClick={() => void publish()}
                disabled={publishState === 'sending'}
              >
                {publishState === 'sending' ? 'Publicando…' : '📊 Publicar Ranking en Discord'}
              </button>
            )}
          </div>
        </div>

        {publishMessage && (
          <p
            className={`mb-3 text-sm ${publishMessage.ok ? 'text-green-400' : 'text-red-400'}`}
            role="status"
          >
            {publishMessage.text}
          </p>
        )}

        {/* Filtros rápidos */}
        <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Filtros del ranking">
          {FILTERS.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setFilter(item.key)}
              className={`rounded-full border px-4 py-1.5 font-display text-xs tracking-widest transition ${
                filter === item.key
                  ? 'border-hextech bg-hextech/15 text-hextech-bright shadow-hextech'
                  : 'border-gold-dark/60 text-parchment-dim hover:border-gold hover:text-gold-light'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {error && (
          <div className="panel border-red-500/40 p-6 text-center text-sm text-red-300">
            ⚠️ {error}
          </div>
        )}

        {loading && !error && (
          <div className="panel p-10 text-center text-sm text-mist">
            Consultando a la Riot API y a Neon…
          </div>
        )}

        {!loading && !error && (
          <div className="panel overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-sm">
              <thead>
                <tr className="border-b border-gold-dark/50 text-[11px] uppercase tracking-[0.2em] text-gold">
                  <th className="px-4 py-3 font-semibold">#</th>
                  <th className="px-4 py-3 font-semibold">Invocador</th>
                  <SortHeader label="SoloQ" active={filter === 'solo'} />
                  <SortHeader label="Flex" active={filter === 'flex'} />
                  <SortHeader label="Racha" active={filter === 'worstStreak'} />
                  <th className="px-4 py-3 font-semibold">Campeón principal</th>
                  <th className="px-4 py-3 font-semibold">Última alerta</th>
                </tr>
              </thead>
              <tbody>
                {entries.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-mist">
                      Todavía no hay invocadores vinculados. Usen /vincular en Discord.
                    </td>
                  </tr>
                )}
                {entries.map((entry, index) => {
                  const { name, tag } = splitRiotId(entry.riotId);
                  const meta = entry.lastRoast ? triggerMeta(entry.lastRoast.triggerType) : null;
                  // Puesto OFICIAL del backend (determinista, calculado tras
                  // ordenar y deduplicar). El filtro de visualización solo
                  // cambia el orden de las filas, NUNCA la numeración: así el
                  // `#` siempre refleja el puesto real en el Ranking de la
                  // Grieta (respaldo: índice de visualización si el backend
                  // no envía `posicion`).
                  const posicion = entry.posicion ?? index + 1;
                  return (
                    <tr
                      // Clave compuesta: un mismo miembro puede tener DOS
                      // filas (cuenta principal + secundaria).
                      key={`${entry.discordId}:${entry.cuenta ?? 'principal'}`}
                      className="border-b border-gold-dark/20 transition last:border-b-0 hover:bg-rift-850/60"
                    >
                      <td className="px-4 py-3 font-display text-gold-dark">{posicion}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <img
                            src={discordDefaultAvatar(entry.discordId)}
                            alt=""
                            loading="lazy"
                            className="h-9 w-9 rounded-full ring-1 ring-gold-dark/70"
                          />
                          <div className="leading-tight">
                            <div className="font-semibold text-parchment">
                              {name}
                              {tag && <span className="text-xs text-mist">#{tag}</span>}
                              {entry.cuenta === 'secundaria' && (
                                <span className="ml-2 rounded border border-hextech/50 px-1.5 py-px text-[9px] tracking-wider text-hextech-bright">
                                  SECUNDARIA
                                </span>
                              )}
                            </div>
                            {posicion === 1 && filter !== 'worstStreak' && (
                              <span className="text-[10px] tracking-widest text-gold">
                                👑 LÍDER
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <RankCell rank={entry.solo} queue="SoloQ" />
                      </td>
                      <td className="px-4 py-3">
                        <RankCell rank={entry.flex} queue="Flex" />
                      </td>
                      <td className="px-4 py-3">
                        <StreakBadge streak={entry.streak} />
                      </td>
                      <td className="px-4 py-3">
                        <ChampionCell catalog={catalog} championName={entry.mainChampion} />
                      </td>
                      <td className="max-w-[220px] px-4 py-3">
                        {entry.lastRoast && meta ? (
                          <div className="leading-tight">
                            <div className="text-[11px] text-hextech">
                              {meta.emoji} {meta.label}
                            </div>
                            <div className="line-clamp-2 text-xs italic text-mist">
                              {sanitizeMentions(entry.lastRoast.content, {
                                discordId: entry.discordId,
                                displayName: name,
                              }) ??
                                (entry.lastRoast.championName
                                  ? `Comentario sobre ${entry.lastRoast.championName}…`
                                  : 'Comentario publicado')}
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-mist">Sin alertas</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── Muro de Posts ───────────────────────────────────────────────── */}
      <section>
        <h2 className="section-title">MURO DE POSTS</h2>
        <p className="section-subtitle">
          Los comentarios sarcásticos que la Grieta dicta cada noche (gemini-3.5-flash-lite) con su
          imagen cacheada en Cloudinary.
        </p>

        {loading && !error && (
          <div className="panel mt-4 p-10 text-center text-sm text-mist">
            Recuperando las crónicas de la IA…
          </div>
        )}

        {posts && posts.posts.length === 0 && !loading && (
          <div className="panel mt-4 p-10 text-center text-sm text-mist">
            El muro está en silencio. La IA todavía no tiene una partida que commentar.
          </div>
        )}

        {posts && posts.posts.length > 0 && (
          <div className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {posts.posts.map((post) => {
              const meta = triggerMeta(post.triggerType);
              const champion = findChampion(catalog, post.championName);
              const { name, tag } = post.riotId ? splitRiotId(post.riotId) : { name: null, tag: null };
              return (
                <article key={post.id} className="panel flex flex-col gap-3 p-4">
                  <header className="flex items-start justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-gold-dark/60 bg-gold/10 px-2.5 py-1 text-[11px] font-semibold tracking-wide text-gold-light">
                      {meta.emoji} {meta.label}
                    </span>
                    <time className="whitespace-nowrap text-[11px] text-mist">
                      {formatDateTime(post.createdAt)}
                    </time>
                  </header>

                  <p className="text-sm italic leading-relaxed text-parchment">
                    {post.content
                      ? `«${
                          sanitizeMentions(
                            post.content,
                            post.riotId
                              ? {
                                  discordId: post.discordId,
                                  displayName: splitRiotId(post.riotId).name,
                                }
                              : null,
                          ) ?? post.content
                        }»`
                      : '«El sarcasmo de la IA se perdió en la Grieta… pero la derrota quedó registrada.»'}
                  </p>

                  {post.imageUrl && (
                    <img
                      src={post.imageUrl}
                      alt={`Banner de ${post.championName ?? 'la partida'}`}
                      loading="lazy"
                      className="max-h-64 w-full rounded border border-gold-dark/50 object-cover"
                    />
                  )}

                  <footer className="mt-auto flex items-center justify-between gap-2 border-t border-gold-dark/30 pt-3 text-xs">
                    <span className="truncate text-parchment-dim">
                      {name ? (
                        <>
                          ⚔️ {name}
                          {tag && <span className="text-mist">#{tag}</span>}
                        </>
                      ) : (
                        '🕵️ Jugador anónimo'
                      )}
                    </span>
                    {post.championName && (
                      <span className="flex items-center gap-1.5 text-mist">
                        {champion && (
                          <img
                            src={champion.iconUrl}
                            alt=""
                            loading="lazy"
                            className="h-5 w-5 rounded-full border border-gold-dark/60 object-cover"
                          />
                        )}
                        {post.championName}
                      </span>
                    )}
                  </footer>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
