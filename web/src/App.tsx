import { useState } from 'react';
import { AuthProvider, useAuth } from './auth';
import TopNav from './components/TopNav';
import PortalView from './views/PortalView';
import ClashView from './views/ClashView';
import BracketView from './views/BracketView';
import WinnersView from './views/WinnersView';
import PrizesView from './views/PrizesView';
import TermsView from './views/TermsView';
import PrivacyView from './views/PrivacyView';
import AdminView from './views/AdminView';

/** Pestañas de la navegación superior del portal (`admin` solo para DISCORD_ADMIN_IDS). */
export type TabKey = 'portal' | 'equipo' | 'llave' | 'ganadores' | 'premios' | 'admin';

/** Rutas legales públicas que se renderizan fuera del shell de pestañas. */
type RutaLegal = 'terminos' | 'privacidad';

/**
 * Lee la ruta legal actual desde el pathname del navegador (`/terms` o
 * `/privacy`); devuelve null en cualquier otra ruta. La navegación entre estas
 * páginas y el portal es completa (href), sin router cliente, así que basta
 * con leer el pathname al renderizar la raíz.
 */
function leerRutaLegal(): RutaLegal | null {
  const ruta = window.location.pathname.replace(/\/+$/, '') || '/';
  if (ruta === '/terms') return 'terminos';
  if (ruta === '/privacy') return 'privacidad';
  return null;
}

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
        <p>LIGOLEYEN · PORTAL RUNATERRA — HECHO CON ⚔️ Y DEMASIADAS PARTIDAS EN LA GRIETA</p>
        {/* Enlaces legales discretos: páginas públicas sin autenticación. */}
        <p className="mt-2">
          <a
            href="/terms"
            className="tracking-[0.15em] transition hover:text-gold-light hover:underline"
          >
            Términos del Servicio
          </a>
          <span className="mx-2 text-gold-dark" aria-hidden="true">
            ·
          </span>
          <a
            href="/privacy"
            className="tracking-[0.15em] transition hover:text-gold-light hover:underline"
          >
            Política de Privacidad
          </a>
        </p>
      </footer>
    </div>
  );
}

export default function App() {
  // Las páginas legales son públicas: no montan AuthProvider ni el shell de
  // pestañas y se renderizan directamente según la ruta de la URL.
  const rutaLegal = leerRutaLegal();
  if (rutaLegal === 'terminos') return <TermsView />;
  if (rutaLegal === 'privacidad') return <PrivacyView />;

  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}
