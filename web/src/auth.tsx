/**
 * Sesión del portal: envoltorio de `GET /api/auth/me` + entrada/salida del
 * flujo OAuth2 de Discord (`/api/auth/discord`, navegación completa porque el
 * backend redirige 302 a discord.com y de vuelta al origin del portal).
 *
 * Al montar se limpian los parámetros `?auth=ok|?auth=error` con los que el
 * callback redirige y se expone como `authNotice` para el banner de la UI.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiError,
  api,
  clearStoredToken,
  discordLoginUrl,
  getStoredToken,
  setStoredToken,
} from './api';
import type { MeResponse } from './types';

interface AuthContextValue {
  /** false mientras se comprueba la sesión inicial. */
  ready: boolean;
  me: MeResponse | null;
  isAuthenticated: boolean;
  isLinked: boolean;
  /** true si la sesión pertenece a DISCORD_ADMIN_IDS (pestaña /admin). */
  isAdmin: boolean;
  /** Aviso post-login (?auth=ok | ?auth=error), ya limpiado de la URL. */
  authNotice: 'ok' | 'error' | null;
  login: () => void;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authNotice, setAuthNotice] = useState<'ok' | 'error' | null>(null);

  const refresh = useCallback(async () => {
    try {
      // `credentials: 'include'` + header `Authorization: Bearer` (respaldo
      // de localStorage) cuando exista token guardado.
      const response = await api.me();
      setMe(response.authenticated ? response : null);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && getStoredToken()) {
        // El respaldo Bearer expiró o es inválido: se descarta y se reintenta
        // solo con la cookie (misma origen), que es la fuente de verdad.
        clearStoredToken();
        try {
          const retry = await api.me();
          setMe(retry.authenticated ? retry : null);
        } catch {
          setMe(null);
        }
      } else {
        // 401 (sin sesión) o fallo de red: el portal queda en modo anónimo.
        setMe(null);
      }
    } finally {
      setReady(true);
    }
  }, []);

  /** Cierra sesión en el backend y limpia el respaldo local. */
  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      //aunque el backend falle, la sesión local se limpia igual.
    }
    clearStoredToken();
    setMe(null);
  }, []);

  useEffect(() => {
    const url = new URL(window.location.href);
    let clean = false;

    // Token de respaldo entregado por el callback en el fragmento (#token=...):
    // se guarda en localStorage (respaldo ante cookies bloqueadas o front en
    // otro subdominio) y se borra de la URL de inmediato.
    if (url.hash.includes('token=')) {
      const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
      const token = hash.get('token');
      if (token) setStoredToken(token);
      url.hash = '';
      clean = true;
    }

    const flag = url.searchParams.get('auth');
    if (flag === 'ok' || flag === 'error') {
      setAuthNotice(flag);
      url.searchParams.delete('auth');
      clean = true;
    }

    if (clean) window.history.replaceState({}, '', url.toString());
    // Fuerza la comprobación inmediata de sesión al montar el portal.
    void refresh();
  }, [refresh]);

  const value = useMemo<AuthContextValue>(
    () => ({
      ready,
      me,
      isAuthenticated: me?.authenticated === true,
      isLinked: me?.lol?.linked === true,
      isAdmin: me?.admin === true,
      authNotice,
      login: () => window.location.assign(discordLoginUrl()),
      logout,
      refresh,
    }),
    [ready, me, authNotice, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth debe usarse dentro de <AuthProvider>');
  return context;
}
