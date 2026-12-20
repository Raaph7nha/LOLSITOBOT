# LIGOLEYEN — Portal web (Fase 2)

Frontend del portal de LIGOLEYEN: **React 18 + Vite 5 + TypeScript + Tailwind CSS 3**
con estética Runaterra/Clash (abismo `#090D16`, oro `#C8AA6E`/`#785A28` y cian
hextech `#0AC8B9`). Se consume la API REST del bot (`src/web/*` del backend).

## Vistas

| Pestaña    | Contenido                                                                    |
| ---------- | ---------------------------------------------------------------------------- |
| PORTAL     | Leaderboard de LP/rachas con filtros + muro de posts (roasts de la IA)       |
| EQUIPO     | Los 5 estandartes de Clash (TOP/JUNGLE/MIDDLE/BOTTOM/UTILITY, capitán = MID) |
| LLAVE      | Cuadro de torneo editable (localStorage) + sorteo de duelos 1v1 ARAM         |
| GANADORES  | MVP, podio y distinciones de la temporada                                     |
| PREMIOS    | Reglas de la bolsa y pools de skins del torneo                                |

## Desarrollo

```bash
# desde la raíz del repo (el backend en http://localhost:3000):
npm run dev          # bot + API (tsx watch)
npm run dev:web      # Vite en http://localhost:5173 (proxea /api → :3000)
```

El dev server de Vite proxea `/api` a `http://localhost:3000`, así que las
cookies de sesión (`SameSite=Lax`) viajan same-origin y el login con Discord
funciona sin configuración extra.

## Producción

```bash
npm run build        # compila el bot (dist/) y el portal (web/dist/)
npm start            # node dist/index.js
```

El backend (`src/web/static.ts`) sirve `web/dist` como SPA estática en todas
las rutas no-`/api` cuando el build existe: **el mismo servicio de Render aloja
bot + portal sin costo adicional**. `GET /health` sigue respondiendo el JSON
histórico para el healthcheck de Render.

### Configuración

- `VITE_API_URL` (opcional, ver `.env.example`): URL base de la API. Sin
  definir, producción usa `https://lolsitobot.onrender.com` y desarrollo usa
  el proxy de Vite.
- `WEB_ORIGIN` (backend, opcional): origin permitido por CORS y destino del
  redirect post-login. En Render debe apuntar al origin del portal
  (`https://lolsitobot.onrender.com`); por defecto es `http://localhost:5173`.

### Notas

- Todas las peticiones usan `credentials: 'include'` (cookie `lolsito_session`:
  HttpOnly · SameSite=Lax · Path=/ · `Secure` detrás del proxy HTTPS de Render
  · 7 días de vida).
- El callback OAuth2 entrega además el token firmado en el fragmento
  `#token=...`: el front lo guarda en `localStorage` como respaldo y lo envía
  como `Authorization: Bearer` (útil si el portal y la API viven en
  subdominios distintos o el navegador bloquea cookies). El botón **SALIR**
  (`POST /api/auth/logout`) cierra sesión en ambos soportes.
- Los retratos de campeones se cargan del CDN público de Data Dragon
  (`ddragon.leagueoflegends.com`), versión más reciente con fallback `14.24.1`.
- El muro de posts muestra el copy de `gemini-3.5-flash-lite` guardado en
  `ai_roast_logs.content` + las imágenes cacheadas en Cloudinary
  (`ligoleyen/roasts`).