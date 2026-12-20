import { useEffect, useMemo, useState } from 'react';

/**
 * LLAVE — Cruces y 1v1 ARAM. Vista de estado local (localStorage): el cuadro
 * de eliminación simple de 8 plazas y el sorteo de duelo 1v1 ARAM se editan
 * aquí mismos; cuando el backend exponga torneos persistentes, esta vista se
 * conectará sin cambiar la estética.
 */

const BRACKET_KEY = 'ligoleyen.bracket.v1';
const ARAM_KEY = 'ligoleyen.aram.v1';
const SIZE = 8;
const ROUND_SIZES = [4, 2, 1];

interface BracketState {
  names: string[];
  /** picks[r][m]: lado ganador (0 = `a`, 1 = `b`) o null sin definir. */
  picks: Array<Array<0 | 1 | null>>;
}

function emptyBracket(): BracketState {
  return {
    names: Array.from({ length: SIZE }, () => ''),
    picks: ROUND_SIZES.map((size) => Array.from({ length: size }, () => null)),
  };
}

function loadBracket(): BracketState {
  try {
    const raw = window.localStorage.getItem(BRACKET_KEY);
    if (!raw) return emptyBracket();
    const parsed = JSON.parse(raw) as Partial<BracketState>;
    if (!Array.isArray(parsed.names) || !Array.isArray(parsed.picks)) return emptyBracket();
    const names = Array.from({ length: SIZE }, (_, i) => String(parsed.names?.[i] ?? ''));
    const picks = ROUND_SIZES.map((size, round) =>
      Array.from({ length: size }, (_, match) => {
        const value = parsed.picks?.[round]?.[match];
        return value === 0 || value === 1 ? value : null;
      }),
    );
    return { names, picks };
  } catch {
    return emptyBracket();
  }
}

/** Nombres de los dos participantes de un partido (round, match). */
function participantNames(state: BracketState, round: number, match: number): [string, string] {
  if (round === 0) {
    return [state.names[match] ?? '', state.names[SIZE - 1 - match] ?? ''];
  }
  return [
    effectiveName(state, round - 1, match * 2),
    effectiveName(state, round - 1, match * 2 + 1),
  ];
}

/** Ganador efectivo de un partido (click explícito o advance automático por bye). */
function effectiveName(state: BracketState, round: number, match: number): string {
  const [a, b] = participantNames(state, round, match);
  const pick = state.picks[round]?.[match] ?? null;
  if (pick === 0 && a) return a;
  if (pick === 1 && b) return b;
  if (a && !b) return a;
  if (b && !a) return b;
  return '';
}

function filledCount(names: string[]): number {
  return names.filter((name) => name.trim() !== '').length;
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function RoundColumn({
  title,
  state,
  round,
  onPick,
}: {
  title: string;
  state: BracketState;
  round: number;
  onPick: (round: number, match: number, side: 0 | 1) => void;
}) {
  const size = ROUND_SIZES[round] ?? 0;
  return (
    <div className="flex min-w-[220px] flex-1 flex-col justify-around gap-4">
      <h3 className="text-center font-display text-xs tracking-[0.35em] text-gold">{title}</h3>
      <div className="flex flex-1 flex-col justify-around gap-4">
        {Array.from({ length: size }, (_, match) => {
          const [a, b] = participantNames(state, round, match);
          const pick = state.picks[round]?.[match] ?? null;
          const decided = Boolean(effectiveName(state, round, match)) && (a || b);
          const sideButton = (side: 0 | 1, name: string) => {
            const isWinner = pick === side && name !== '';
            const isAuto = name !== '' && (side === 0 ? !b : !a);
            return (
              <button
                type="button"
                disabled={!name || isAuto}
                onClick={() => onPick(round, match, side)}
                className={`w-full truncate rounded border px-3 py-2 text-left text-sm transition ${
                  isWinner
                    ? 'border-gold bg-gold/15 font-semibold text-gold-light shadow-goldglow'
                    : name
                      ? 'border-gold-dark/60 text-parchment hover:border-hextech hover:text-hextech-bright'
                      : 'cursor-default border-gold-dark/30 text-mist/50'
                }`}
                title={isAuto ? 'Avanza automáticamente (bye)' : undefined}
              >
                {name || '—'}
                {isAuto && name ? ' 🟢' : ''}
              </button>
            );
          };
          return (
            <div
              key={match}
              className={`rounded border p-2 ${
                decided ? 'border-gold-dark/70 bg-rift-850/60' : 'border-gold-dark/30'
              }`}
            >
              <div className="flex flex-col gap-1.5">
                {sideButton(0, a)}
                <div className="text-center text-[9px] tracking-[0.4em] text-mist">VS</div>
                {sideButton(1, b)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function BracketView() {
  const [bracket, setBracket] = useState<BracketState>(loadBracket);
  const [aramRoster, setAramRoster] = useState('');
  const [duel, setDuel] = useState<{ a: string; b: string } | null>(null);
  const [duelError, setDuelError] = useState<string | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(BRACKET_KEY, JSON.stringify(bracket));
    } catch {
      // localStorage lleno/bloqueado: el cuadro sigue funcionando en memoria.
    }
  }, [bracket]);

  useEffect(() => {
    try {
      window.localStorage.setItem(ARAM_KEY, aramRoster);
    } catch {
      // ignorar
    }
  }, [aramRoster]);

  const champion = effectiveName(bracket, 2, 0);
  const filled = filledCount(bracket.names);

  const setName = (index: number, value: string) => {
    setBracket((current) => {
      const names = [...current.names];
      names[index] = value;
      return { ...current, names };
    });
  };

  const pick = (round: number, match: number, side: 0 | 1) => {
    setBracket((current) => {
      const picks = current.picks.map((round_) => [...round_]);
      picks[round][match] = picks[round][match] === side ? null : side;
      return { ...current, picks };
    });
  };

  const resetBracket = () => {
    setBracket(emptyBracket());
  };

  const shuffleNames = () => {
    setBracket((current) => {
      const filledNames = shuffle(current.names.filter((name) => name.trim() !== ''));
      const names = Array.from({ length: SIZE }, (_, i) => filledNames[i] ?? '');
      return { names, picks: emptyBracket().picks };
    });
  };

  const aramNames = useMemo(
    () =>
      aramRoster
        .split(/[\n,;]+/)
        .map((name) => name.trim())
        .filter(Boolean),
    [aramRoster],
  );

  const drawDuel = () => {
    setDuelError(null);
    if (aramNames.length < 2) {
      setDuelError('Escribe al menos 2 invocadores (uno por línea o separados por coma).');
      return;
    }
    const [first, second] = shuffle(aramNames);
    setDuel({ a: first, b: second });
  };

  return (
    <div className="animate-fade-up space-y-10">
      {/* ── Cuadro de torneo ────────────────────────────────────────────── */}
      <section>
        <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="section-title">LLAVE — CRUCES DEL TORNEO</h1>
            <p className="section-subtitle">
              Eliminación simple de 8 plazas. Escribe a los invocadores, pulsa «Azar» para mezclar
              los cruces y haz click en el ganador de cada serie para avanzar de ronda.
            </p>
          </div>
          <div className="flex gap-2">
            <button type="button" className="btn-hextech" onClick={shuffleNames}>
              🎲 Azar cruces
            </button>
            <button type="button" className="btn-ghost" onClick={resetBracket}>
              ♻️ Reiniciar cuadro
            </button>
          </div>
        </div>

        <div className="panel p-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {bracket.names.map((name, index) => (
              <label key={index} className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-[0.3em] text-mist">
                  Semilla {index + 1}
                </span>
                <input
                  className="input-rift"
                  placeholder="Invocador…"
                  value={name}
                  maxLength={24}
                  onChange={(event) => setName(index, event.target.value)}
                />
              </label>
            ))}
          </div>

          {filled < 2 ? (
            <p className="mt-5 rounded border border-gold-dark/50 bg-gold/5 px-4 py-3 text-center text-sm text-gold-light">
              ✍️ Escribe al menos 2 invocadores para trazar la llave.
            </p>
          ) : (
            <div className="mt-6 flex flex-col gap-6 lg:flex-row lg:items-stretch">
              <RoundColumn title="CUARTOS" state={bracket} round={0} onPick={pick} />
              <RoundColumn title="SEMIFINALES" state={bracket} round={1} onPick={pick} />
              <RoundColumn title="FINAL" state={bracket} round={2} onPick={pick} />
              <div className="flex min-w-[220px] flex-1 flex-col items-center justify-center gap-3">
                <h3 className="text-center font-display text-xs tracking-[0.35em] text-gold">
                  CAMPEÓN
                </h3>
                <div
                  className={`flex min-h-[120px] w-full flex-col items-center justify-center rounded border p-4 text-center ${
                    champion
                      ? 'animate-glow-pulse border-gold bg-gold/10'
                      : 'border-gold-dark/30 border-dashed'
                  }`}
                >
                  {champion ? (
                    <>
                      <span className="text-3xl">🏆</span>
                      <span className="mt-2 font-display text-lg font-bold tracking-wider text-gold-light">
                        {champion}
                      </span>
                      <span className="mt-1 text-[10px] tracking-[0.3em] text-hextech">
                        CAMPEÓN LIGOLEYEN
                      </span>
                    </>
                  ) : (
                    <span className="text-sm text-mist">La corona espera a su dueño…</span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* ── 1v1 ARAM ────────────────────────────────────────────────────── */}
      <section>
        <h2 className="section-title">1V1 ARAM — SORTEO DE DUELO</h2>
        <p className="section-subtitle">
          Pega la lista de participantes y sortea duelos aleatorios para el modo ARAM del servidor.
        </p>

        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div className="panel p-5">
            <label className="flex h-full flex-col gap-2">
              <span className="text-[10px] uppercase tracking-[0.3em] text-mist">
                Participantes (uno por línea o separados por coma)
              </span>
              <textarea
                className="input-rift min-h-[160px] flex-1 resize-y"
                placeholder={'Rafa#LA1\nCarla#LAG\n…'}
                value={aramRoster}
                onChange={(event) => setAramRoster(event.target.value)}
              />
            </label>
            <div className="mt-3 flex items-center gap-3">
              <button type="button" className="btn-gold" onClick={drawDuel}>
                🎲 Sortear duelo 1v1
              </button>
              {duel && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    setDuel(null);
                    setDuelError(null);
                  }}
                >
                  Limpiar
                </button>
              )}
            </div>
            {duelError && <p className="mt-2 text-sm text-red-400">⚠️ {duelError}</p>}
          </div>

          <div className="panel flex flex-col items-center justify-center gap-4 p-6">
            {duel ? (
              <>
                <div className="flex w-full items-center justify-center gap-4">
                  <div className="flex-1 rounded border border-gold/70 bg-gold/10 px-4 py-6 text-center shadow-goldglow">
                    <div className="text-2xl">⚔️</div>
                    <div className="mt-2 break-words font-display text-lg font-bold tracking-wide text-gold-light">
                      {duel.a}
                    </div>
                  </div>
                  <span className="font-display text-2xl font-bold text-hextech drop-shadow-[0_0_8px_rgba(10,200,185,0.6)]">
                    VS
                  </span>
                  <div className="flex-1 rounded border border-hextech/70 bg-hextech/10 px-4 py-6 text-center shadow-hextech">
                    <div className="text-2xl">🏹</div>
                    <div className="mt-2 break-words font-display text-lg font-bold tracking-wide text-hextech-bright">
                      {duel.b}
                    </div>
                  </div>
                </div>
                <p className="text-center text-xs text-mist">
                  Modo: ARAM 1v1 · Sin invocador, sin hechizos de escape… pura habilidad (y un
                  poco de suerte).
                </p>
              </>
            ) : (
              <p className="py-10 text-center text-sm text-mist">
                En espera del sorteo… pega participantes y pulsa «Sortear duelo 1v1».
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}