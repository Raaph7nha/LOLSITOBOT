import { useState } from 'react';
import { AuthProvider, useAuth } from './auth';
import TopNav from './components/TopNav';
import PortalView from './views/PortalView';
import ClashView from './views/ClashView';
import BracketView from './views/BracketView';
import WinnersView from './views/WinnersView';
import PrizesView from './views/PrizesView';
import AdminView from './views/AdminView';

/** Pestañas de la navegación superior del portal (`admin` solo para DISCORD_ADMIN_IDS). */
export type TabKey = 'portal' | 'equipo' | 'llave' | 'ganadores' | 'premios' | 'admin';

/** Banner de resultado del callback OAuth2 (?auth=ok | ?auth=error). */
function AuthNoticeBanner() {
  const { authNotice } = useAuth();
  const [dismissed, setDismissed] = useState(false);
  if (!authNotice || dismissed) return null;

  const ok = authNotice === 'ok';
  return (
    <div
      className={`border-b px-4 py-2 text-center text-sm tracking-wide ${
        ok
          ? 'border-hextech/40 bg-hextech/10 text-hextech-bright'
          : 'border-red-500/40 bg-red-500/10 text-red-300'
      }`}
    >
      {ok
        ? '⚡ Sesión iniciada con Discord. Bienvenido a Runaterra.'
        : '⚠️ No pudimos iniciar la sesión con Discord. Inténtalo de nuevo.'}
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className="ml-3 text-xs opacity-70 transition hover:opacity-100"
        aria-label="Cerrar aviso"
      >
        ✕
      </button>
    </div>
  );
}

function Shell() {
  const { isAdmin } = useAuth();
  const [tab, setTab] = useState<TabKey>('portal');

  return (
    <div className="flex min-h-screen flex-col">
      <TopNav tab={tab} onTab={setTab} />
      <AuthNoticeBanner />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8">
        {tab === 'portal' && <PortalView />}
        {tab === 'equipo' && <ClashView />}
        {tab === 'llave' && <BracketView />}
        {tab === 'ganadores' && <WinnersView />}
        {tab === 'premios' && <PrizesView />}
        {tab === 'admin' && isAdmin && <AdminView />}
      </main>
      <footer className="border-t border-gold-dark/40 bg-rift-950/80 py-4 text-center text-[11px] tracking-[0.25em] text-mist">
        LIGOLEYEN · PORTAL RUNATERRA — HECHO CON ⚔️ Y DEMASIADAS PARTIDAS EN LA GRIETA
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}
