# AGENTS.md — Reglas del proyecto `LOLSITOBOT`

Instrucciones obligatorias para cualquier agente de IA que modifique este repositorio.

## 🔄 Regla post-cambio (OBLIGATORIA en cada sesión)

Después de **cada modificación de código** en este proyecto, antes de dar la tarea por
terminada, DEBES ejecutar estos pasos en orden:

1. **Validar la compilación**

   ```bash
   npm run build
   ```

   Debe terminar **sin errores**. Si falla, corrígelo antes de continuar; no hagas commit
   de código que no compila.

2. **Verificar que `.env` NO esté incluido**

   Confirma con `git status` que `.env` (y cualquier otro secreto) no aparece en los cambios
   preparados ni rastreado por Git. `.env` está en `.gitignore`; **nunca** debe subirse.
   Si por error estuviera rastreado, quítalo del índice con:

   ```bash
   git rm --cached .env
   ```

3. **Sincronizar y redesplegar automáticamente**

   ```bash
   git add .
   git commit -m "<mensaje descriptivo y conciso del cambio>"
   git push origin main
   ```

   El push a `main` **dispara el redespliegue automático en Render**. No te saltes este paso:
   el objetivo es que cada cambio quede desplegado.

## 📌 Contexto del proyecto

- **Repositorio remoto:** `https://github.com/Raaph7nha/LOLSITOBOT.git` (rama `main`).
- **Stack:** TypeScript + discord.js v14 + PostgreSQL (Neon DB, vía `pg`) + API de Riot.
- **Salud/despliegue:** el bot expone un healthcheck HTTP en `GET /health` (Render lo usa).
- **Base de datos:** solo PostgreSQL. El proyecto ya **no** usa SQLite; no reintroduzcas
  `better-sqlite3` ni archivos `.db`/`.sqlite`.

## 🔒 Seguridad (siempre)

- Nunca subas secretos: `.env`, API keys, tokens, `DATABASE_URL`, etc.
- Antes de dudar de un archivo, revisa `.gitignore`.
- Los comandos de Discord y la lógica de Riot/OP.GG ya están implementados; mantén el
  código tipado y modular siguiendo la estructura de `src/`.
