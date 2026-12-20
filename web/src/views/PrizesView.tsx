/**
 * PREMIOS — Reglas de la bolsa y pools de skins del torneo LIGOLEYEN. Vista
 * estática (sin llamadas a la API): la versión oficial de cada temporada se
 * publica en #clash-torneos.
 */

const PRIZES = [
  {
    emoji: '🥇',
    title: 'CAMPEÓN',
    border: 'border-gold shadow-goldglow',
    accent: 'text-gold-light',
    perks: [
      'Rol dorado «CAMPEÓN LIGOLEYEN» en el servidor',
      'Elección de una skin legendaria del pool del torneo',
      'Lugar permanente en el muro de GANADORES',
    ],
  },
  {
    emoji: '🥈',
    title: 'SUBCAMPEÓN',
    border: 'border-slate-300/60',
    accent: 'text-slate-200',
    perks: [
      'Rol plateado «SUBCAMPEÓN»',
      'Pool de skins épicas para elegir',
      'Mención en el anuncio oficial de #clash-torneos',
    ],
  },
  {
    emoji: '🥉',
    title: 'TERCER PUESTO',
    border: 'border-amber-700/70',
    accent: 'text-amber-500',
    perks: [
      'Rol bronce «PODIO»',
      'Acceso al sorteo de skins del podio',
      'Respeto eterno (y algo de lástima)',
    ],
  },
  {
    emoji: '🏆',
    title: 'MVP DEL CLASH',
    border: 'border-hextech/60 shadow-hextech',
    accent: 'text-hextech-bright',
    perks: [
      'Rol «MVP» destacado en el servidor',
      'Banner propio en el muro de posts de la IA',
      'Prioridad en el siguiente sorteo de skins',
    ],
  },
] as const;

const RULES = [
  'La bolsa se activa solo con la escuadra 5/5 confirmada desde el portal (estandartes ocupados antes del inicio del Clash).',
  'Quien ocupe un estandarte y no se presente pierde su lugar en el reparto: la línea pasa al suplente designado en #clash-torneos.',
  'AFK, intentional feeding o boosting en serie anulan el premio individual de esa partida (fair play ante todo).',
  'Los premios se entregan en #reportes-lolsito dentro de las 48 h siguientes al cierre del torneo.',
  'La vinculación de cuenta Riot (/vincular) es obligatoria: sin vínculo no hay estandarte ni premio.',
] as const;

const SKIN_POOLS = [
  {
    title: 'POOL LEGENDARIO',
    note: 'Para el campeón del torneo: una skin legendaria a elección dentro del pool publicado cada temporada.',
  },
  {
    title: 'POOL ÉPICO',
    note: 'Subcampeón y MVP: skins épicas o maestras del pool, también a elección.',
  },
  {
    title: 'SORTEO 5/5',
    note: 'Toda escuadra confirmada entra al sorteo de skins al azar entre participantes, sin importar el resultado.',
  },
] as const;

export default function PrizesView() {
  return (
    <div className="animate-fade-up space-y-10">
      <div className="text-center">
        <h1 className="section-title">PREMIOS — BOLSA DEL TORNEO</h1>
        <p className="section-subtitle mx-auto max-w-2xl">
          Glorias, roles y skins para los valientes de la Grieta. La bolsa de LIGOLEYEN premia el
          mérito… y juga con el tilt ajeno.
        </p>
      </div>

      {/* Cartel de premios */}
      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {PRIZES.map((prize) => (
          <article key={prize.title} className={`panel flex flex-col p-5 ${prize.border}`}>
            <div className="text-center text-3xl">{prize.emoji}</div>
            <h2
              className={`mt-2 text-center font-display text-base font-bold tracking-[0.2em] ${prize.accent}`}
            >
              {prize.title}
            </h2>
            <ul className="mt-4 space-y-2 text-sm text-parchment-dim">
              {prize.perks.map((perk) => (
                <li key={perk} className="flex gap-2">
                  <span className="text-gold-dark">◆</span>
                  <span>{perk}</span>
                </li>
              ))}
            </ul>
          </article>
        ))}
      </section>

      {/* Reglas de la bolsa */}
      <section className="panel p-6">
        <h2 className="font-display text-sm tracking-[0.3em] text-gold">REGLAS DE LA BOLSA</h2>
        <ol className="mt-4 space-y-3 text-sm text-parchment-dim">
          {RULES.map((rule, index) => (
            <li key={rule} className="flex gap-3">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-gold-dark/70 font-display text-xs text-gold">
                {index + 1}
              </span>
              <span>{rule}</span>
            </li>
          ))}
        </ol>
      </section>

      {/* Pools de skins */}
      <section>
        <h2 className="mb-4 font-display text-lg tracking-[0.25em] text-gold">POOLS DE SKINS</h2>
        <div className="grid gap-4 md:grid-cols-3">
          {SKIN_POOLS.map((pool) => (
            <article key={pool.title} className="panel p-5">
              <h3 className="font-display text-xs tracking-[0.3em] text-hextech-bright">
                🎁 {pool.title}
              </h3>
              <p className="mt-3 text-sm text-parchment-dim">{pool.note}</p>
            </article>
          ))}
        </div>
        <p className="mt-4 text-center text-xs text-mist">
          Los montos, roles y pools se ajustan cada temporada: la versión oficial siempre se
          publica en #clash-torneos antes del inicio del Clash.
        </p>
      </section>
    </div>
  );
}