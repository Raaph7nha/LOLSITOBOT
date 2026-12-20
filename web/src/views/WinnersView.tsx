import { useEffect, useMemo, useState } from 'react';
import { api, apiErrorMessage } from '../api';
import { findChampion, loadChampionCatalog, type ChampionCatalog } from '../lib/champions';
import { discordDefaultAvatar, splitRiotId, tierTextClass, tierLabel } from '../lib/format';
import type { LeaderboardEntry, LeaderboardResponse } from '../types';

const PODIUM_META = [
  { medal: '🥇', place: 'PRIMER PUESTO', border: 'border-gold shadow-goldglow', text: 'text-gold-light' },
  { medal: '🥈', place: 'SEGUNDO PUESTO', border: 'border-slate-300/60', text: 'text-slate-200' },
  { medal: '🥉', place: 'TERCER PUESTO', border: 'border-amber-700/70', text: 'text-amber-500' },
] as const;

function PlayerLine({ entry, subtitle }: { entry: LeaderboardEntry; subtitle?: string }) {
  const { name, tag } = splitRiotId(entry.riotId);
  return (
    <div className="flex items-center gap-3">
      <img
        src={discordDefaultAvatar(entry.discordId)}
        alt=""
        loading="lazy"
        className="h-10 w-10 rounded-full ring-1 ring-gold-dark/70"
      />
      <div className="leading-tight">
        <div className="font-semibold text-parchment">
          {name}
          {tag && <span className="text-xs text-mist">#{tag}</span>}
        </div>
        {subtitle && <div className="text-xs text-mist">{subtitle}</div>}
      </div>
    </div>
  );
}

export default function WinnersView() {
  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [catalog, setCatalog] = useState<ChampionCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .leaderboard()
      .then(setData)
      .catch((err) => setError(apiErrorMessage(err, 'No pudimos cargar el salón de la fama.')))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadChampionCatalog()
      .then(setCatalog)
      .catch(() => setCatalog(null));
  }, []);

  const entries = data?.entries ?? [];
  const mvp = entries[0] ?? null;
  const podium = useMemo(() => entries.slice(0, 3), [entries]);

  const bestWinStreak = useMemo(() => {
    let best: LeaderboardEntry | null = null;
    for (const entry of entries) {
      if (entry.streak?.kind !== 'win') continue;
      if (!best || (best.streak?.count ?? 0) < entry.streak.count) best = entry;
    }
    return best;
  }, [entries]);

  const worstLossStreak = useMemo(() => {
    let worst: LeaderboardEntry | null = null;
    for (const entry of entries) {
      if (entry.streak?.kind !== 'loss') continue;
      if (!worst || (worst.streak?.count ?? 0) < entry.streak.count) worst = entry;
    }
    return worst;
  }, [entries]);

  const mvpChampion = findChampion(catalog, mvp?.mainChampion ?? null);

  return (
    <div className="animate-fade-up space-y-8">
      <div>
        <h1 className="section-title">GANADORES — SALÓN DE LA FAMA</h1>
        <p className="section-subtitle">
          MVP, podio y distinciones de la temporada de LIGOLEYEN, calculados en vivo desde el
          leaderboard de la Grieta.
        </p>
      </div>

      {error && (
        <div className="panel border-red-500/40 p-6 text-center text-sm text-red-300">
          ⚠️ {error}
        </div>
      )}
      {loading && !error && (
        <div className="panel p-10 text-center text-sm text-mist">
          Puliendo la historia de la liga…
        </div>
      )}

      {!loading && !error && entries.length === 0 && (
        <div className="panel p-10 text-center text-sm text-mist">
          Todavía no hay invocadores vinculados: el salón de la fama está vacío por ahora.
        </div>
      )}

      {!loading && !error && mvp && (
        <>
          {/* MVP de la temporada */}
          <section className="panel animate-glow-pulse overflow-hidden border-gold/80">
            <div className="border-b border-gold-dark/50 bg-gradient-to-r from-gold/20 via-transparent to-gold/20 px-6 py-3 text-center font-display text-sm tracking-[0.35em] text-gold-light">
              👑 MVP DE LA TEMPORADA
            </div>
            <div className="flex flex-col items-center gap-5 p-8 sm:flex-row sm:justify-center sm:gap-10">
              <img
                src={discordDefaultAvatar(mvp.discordId)}
                alt=""
                className="h-24 w-24 rounded-full border-4 border-gold shadow-goldglow"
              />
              <div className="text-center sm:text-left">
                <div className="font-display text-3xl font-bold tracking-wider text-gold-light">
                  {splitRiotId(mvp.riotId).name}
                  {splitRiotId(mvp.riotId).tag && (
                    <span className="text-lg text-mist">#{splitRiotId(mvp.riotId).tag}</span>
                  )}
                </div>
                <div className={`mt-1 text-lg font-bold ${tierTextClass(mvp.solo?.tier)}`}>
                  {mvp.solo ? `${tierLabel(mvp.solo.tier)}${mvp.solo.division ? ` ${mvp.solo.division}` : ''} · ${mvp.solo.leaguePoints} LP` : 'Sin clasificar'}
                </div>
                {mvp.solo && (
                  <div className="mt-1 text-sm text-mist">
                    {mvp.solo.wins}V / {mvp.solo.losses}D esta temporada
                  </div>
                )}
              </div>
              {mvpChampion && (
                <div className="flex flex-col items-center gap-2">
                  <img
                    src={mvpChampion.iconUrl}
                    alt={mvpChampion.name}
                    className="h-16 w-16 rounded-full border-2 border-gold-dark object-cover"
                  />
                  <span className="text-xs text-parchment-dim">{mvpChampion.name}</span>
                  <span className="text-[9px] tracking-[0.3em] text-hextech">CAMPEÓN PRINCIPAL</span>
                </div>
              )}
            </div>
          </section>

          {/* Podio */}
          <section>
            <h2 className="mb-4 font-display text-lg tracking-[0.25em] text-gold">PODIO ACTUAL</h2>
            <div className="grid gap-4 md:grid-cols-3">
              {podium.map((entry, index) => {
                const meta = PODIUM_META[index];
                if (!meta) return null;
                return (
                  <article key={entry.discordId} className={`panel p-5 ${meta.border}`}>
                    <div className={`font-display text-xs tracking-[0.3em] ${meta.text}`}>
                      {meta.medal} {meta.place}
                    </div>
                    <div className="mt-4">
                      <PlayerLine
                        entry={entry}
                        subtitle={
                          entry.solo
                            ? `${tierLabel(entry.solo.tier)}${entry.solo.division ? ` ${entry.solo.division}` : ''} · ${entry.solo.leaguePoints} LP`
                            : 'Sin clasificar'
                        }
                      />
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        </>
      )}

      {/* Distinciones */}
      {!loading && !error && (bestWinStreak || worstLossStreak) && (
        <section className="grid gap-4 md:grid-cols-2">
          {bestWinStreak?.streak && (
            <article className="panel border-green-500/40 p-5">
              <h3 className="font-display text-xs tracking-[0.3em] text-green-400">
                🔥 RACHA DE VICTORIAS MÁS LARGA
              </h3>
              <div className="mt-4">
                <PlayerLine
                  entry={bestWinStreak}
                  subtitle={`${bestWinStreak.streak.count} victorias seguidas — la Grieta tiembla`}
                />
              </div>
            </article>
          )}
          {worstLossStreak?.streak && (
            <article className="panel border-red-500/40 p-5">
              <h3 className="font-display text-xs tracking-[0.3em] text-red-400">
                📉 PEOR RACHA DE DERROTAS
              </h3>
              <div className="mt-4">
                <PlayerLine
                  entry={worstLossStreak}
                  subtitle={`${worstLossStreak.streak.count} derrotas seguidas — ¡a respirar!`}
                />
              </div>
            </article>
          )}
        </section>
      )}

      {/* Reglas del historial */}
      <section className="panel p-6">
        <h3 className="font-display text-sm tracking-[0.3em] text-gold">CÓMO SE OTORGA EL MVP</h3>
        <ul className="mt-3 list-inside list-disc space-y-2 text-sm text-parchment-dim">
          <li>El MVP de la temporada es el líder del ranking de SoloQ (tier + división + LP).</li>
          <li>El podio reúne al top 3 de la clasificación general del leaderboard.</li>
          <li>
            Cada Clash confirmado 5/5 archivará su escuadra aquí: el historial de MVPs y podios del
            servidor se construye torneo a torneo y se anuncia en #clash-torneos.
          </li>
        </ul>
      </section>
    </div>
  );
}