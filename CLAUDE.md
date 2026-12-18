# CLAUDE.md — Reglas del proyecto `LOLSITOBOT`

Estas reglas aplican a Claude (y a cualquier agente) que trabaje en este repositorio.
La versión extendida vive en [`AGENTS.md`](./AGENTS.md); el resumen obligatorio es:

## 🔄 Después de CADA cambio de código

1. **Compila y verifica:**

   ```bash
   npm run build
   ```

   Debe pasar **sin errores**. Si no, corrígelo antes de seguir.

2. **Confirma que `.env` no se sube:**

   Revisa `git status`; `.env` está en `.gitignore` y nunca debe estar rastreado.
   Si apareciera rastreado: `git rm --cached .env`.

3. **Commit + push automático (dispara el redespliegue en Render):**

   ```bash
   git add .
   git commit -m "<mensaje descriptivo del cambio>"
   git push origin main
   ```

   Hazlo automáticamente al terminar cada modificación; el push a `main` redespliega Render.

## 📌 Recordatorios

- Remoto: `https://github.com/Raaph7nha/LOLSITOBOT.git` (rama `main`).
- Stack: TypeScript + discord.js v14 + **PostgreSQL (Neon)** + Riot API. **No** usar SQLite.
- Healthcheck disponible en `GET /health` (lo consume Render).
- Nunca subir secretos (`.env`, `DATABASE_URL`, tokens, API keys).
