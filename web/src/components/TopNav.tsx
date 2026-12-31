import { useAuth } from '../auth';
import { discordLoginUrl } from '../api';
import { splitRiotId } from '../lib/format';
import type { TabKey } from '../App';

const TABS_BASE: Array<{ key: TabKey; label: string }> = [
  { key: 'portal', label: 'PORTAL' },
  { key: 'perfiles', label: 'PERFILES' },
  { key: 'equipo', label: 'EQUIPO' },
  { key: 'llave', label: 'LLAVE' },
  { key: 'ganadores', label: 'GANADORES' },
  { key: 'premios', label: 'PREMIOS' },
];

/** Pestaña extra del panel de administración (solo DISCORD_ADMIN_IDS). */
const TAB_ADMIN: { key: TabKey; label: string } = { key: 'admin', label: 'ADMIN' };

/** Marca hexagonal dorada del portal (inline SVG, sin assets externos). */
function HexMark() {
  return (
    <svg viewBox="0 0 64 64" className="h-9 w-9" aria-hidden="true">
      <polygon
        points="32,2 58,17 58,47 32,62 6,47 6,17"
        fill="#0B1120"
        stroke="#C8AA6E"
        strokeWidth="3"
      />
      <text
        x="32"
        y="43"
        fontSize="30"
        textAnchor="middle"
        fill="#0AC8B9"
        fontFamily="Georgia, serif"
      >
        L
      </text>
    </svg>
  );
}

/** Icono oficial de Discord (simple-icons, dominio público). */
function DiscordIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current" aria-hidden="true">
      <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.182 0-2.157-1.085-2.157-2.419 0-1.333.955-2.418 2.157-2.418 1.21 0 2.176 1.095 2.157 2.418 0 1.334-.956 2.419-2.157 2.419zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.418 2.157-2.418 1.21 0 2.176 1.095 2.157 2.418 0 1.334-.947 2.419-2.157 2.419Z" />
    </svg>
  );
}

interface TopNavProps {
  tab: TabKey;
  onTab: (tab: TabKey) => void;
}

export default function TopNav({ tab, onTab }: TopNavProps) {
  const { ready, me, isAuthenticated, isAdmin, logout } = useAuth();

  // La pestaña ADMIN solo existe para miembros de DISCORD_ADMIN_IDS (el
  // backend vuelve a verificar la autorización en cada ruta /api/admin/*).
  const tabs = isAdmin ? [...TABS_BASE, TAB_ADMIN] : TABS_BASE;

  const navButton = (item: { key: TabKey; label: string }, mobile: boolean) => {
    const active = tab === item.key;
    return (
      <button
        key={item.key}
        type="button"
        onClick={() => onTab(item.key)}
        className={`whitespace-nowrap px-4 py-2 font-display text-sm tracking-[0.2em] transition ${
          mobile ? '' : 'border-b-2'
        } ${
          active
            ? 'border-gold text-gold-light drop-shadow-[0_0_6px_rgba(200,170,110,0.45)]'
            : 'border-transparent text-parchment-dim hover:text-gold-light'
        }`}
        aria-current={active ? 'page' : undefined}
      >
        {item.label}
      </button>
    );
  };

  return (
    <header className="sticky top-0 z-40 border-b border-gold-dark/60 bg-rift-950/90 backdrop-blur">
      <div className="mx-auto flex h-16 w-full max-w-7xl items-center gap-6 px-4">
        {/* Marca */}
        <button
          type="button"
          onClick={() => onTab('portal')}
          className="flex items-center gap-3"
          aria-label="Ir al PORTAL"
        >
          <HexMark />
          <span className="flex flex-col items-start leading-tight">
            <span className="bg-gradient-to-b from-gold-light to-gold bg-clip-text font-display text-lg font-bold tracking-[0.25em] text-transparent">
              LIGOLEYEN
            </span>
            <span className="text-[9px] tracking-[0.4em] text-hextech">PORTAL · RUNATERRA</span>
          </span>
        </button>

        {/* Navegación (desktop) */}
        <nav className="hidden flex-1 items-center gap-1 md:flex" aria-label="Principal">
          {tabs.map((item) => navButton(item, false))}
        </nav>
        <div className="flex-1 md:hidden" />

        {/* Sesión */}
        <div className="flex items-center">
          {!ready ? (
            <div className="h-9 w-36 animate-pulse rounded-full bg-rift-800" />
          ) : isAuthenticated && me?.user ? (
            <div className="flex items-center gap-2">
              {/* Avatar + Riot ID vinculado (o aviso de vinculación pendiente) */}
              <div className="flex items-center gap-3 rounded-full border border-gold-dark/60 bg-rift-900/70 py-1 pl-1 pr-4">
                <img
                  src={me.user.avatarUrl}
                  alt={`Avatar de ${me.user.displayName}`}
                  className="h-8 w-8 rounded-full ring-2 ring-gold-dark/80"
                  loading="lazy"
                />
                <span className="flex flex-col leading-tight">
                  <span className="max-w-[140px] truncate text-sm font-semibold text-parchment">
                    {me.lol?.linked && me.lol.riotId
                      ? splitRiotId(me.lol.riotId).name
                      : me.user.displayName}
                  </span>
                  <span
                    className={`text-[10px] tracking-wider ${
                      me.lol?.linked ? 'text-hextech' : 'text-gold'
                    }`}
                  >
                    {me.lol?.linked && me.lol.riotId
                      ? `#${splitRiotId(me.lol.riotId).tag} · vinculado`
                      : 'vincula tu Riot ID con /vincular'}
                  </span>
                </span>
              </div>
              {/* Cierre de sesión discreto: expira cookie + respaldo local */}
              <button
                type="button"
                onClick={() => void logout()}
                title="Cerrar sesión"
                aria-label="Cerrar sesión"
                className="rounded-full border border-gold-dark/50 px-3 py-1.5 font-display text-[10px] tracking-[0.2em] text-mist transition hover:border-red-400/60 hover:text-red-300"
              >
                SALIR
              </button>
            </div>
          ) : (
            <a href={discordLoginUrl()} className="btn-gold animate-glow-pulse">
              <DiscordIcon />
              Entrar con Discord
            </a>
          )}
        </div>
      </div>

      {/* Navegación (móvil) */}
      <nav
        className="flex gap-1 overflow-x-auto border-t border-gold-dark/30 px-2 md:hidden"
        aria-label="Principal (móvil)"
      >
        {tabs.map((item) => navButton(item, true))}
      </nav>
    </header>
  );
}
