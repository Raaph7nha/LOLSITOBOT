import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// https://vite.dev/config/
//
// El portal se construye a `web/dist`, que el backend (src/web/server.ts +
// src/web/static.ts) sirve como SPA estática en las rutas no-/api: el mismo
// servicio de Render aloja bot + portal sin costo adicional.
//
// En desarrollo, `npm run dev` levanta Vite en el puerto 5173 (el WEB_ORIGIN
// por defecto del backend) y proxea `/api` → http://localhost:3000, de modo
// que las cookies de sesión (SameSite=Lax) viajen same-origin.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});