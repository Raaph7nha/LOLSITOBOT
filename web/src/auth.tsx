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
import { api, discordLoginUrl } from './api';
import type { MeResponse } from './types';

interface AuthContextValue {
  /** false mientras se comprueba la sesión inicial. */
  ready: boolean;
  me: MeResponse | null;
  isAuthenticated: boolean;
  isLinked: boolean;
  /** Aviso post-login (?auth=ok | ?auth=error), ya limpiado de la URL. */
  authNotice: 'ok' | 'error' | null;
  login: () => void;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authNotice, setAuthNotice] = useState<'ok' | 'error' | null>(null);

  const refresh = useCallback(async () => {
    try {
      const response = await api.me();
      setMe(response.authenticated ? response : null);
    } catch {
      // 401 (sin sesión) o fallo de red: el portal queda en modo anónimo.
      setMe(null);
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    const url = new URL(window.location.href);
    const flag = url.searchParams.get('auth');
    if (flag === 'ok' || flag === 'error') {
      setAuthNotice(flag);
      url.searchParams.delete('auth');
      window.history.replaceState({}, '', url.toString());
    }
    void refresh();
  }, [refresh]);

  const value = useMemo<AuthContextValue>(
    () => ({
      ready,
      me,
      isAuthenticated: me?.authenticated === true,
      isLinked: me?.lol?.linked === true,
      authNotice,
      login: () => window.location.assign(discordLoginUrl()),
      refresh,
    }),
    [ready, me, authNotice, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth debe usarse dentro de <AuthProvider>');
  return context;
}