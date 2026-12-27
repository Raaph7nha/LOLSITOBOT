# AGENTS.md — Reglas del proyecto `LOLSITOBOT`

Instrucciones obligatorias para cualquier agente de IA que modifique este repositorio.

## 🇪🇸 Regla de idioma: todo en español (PERMANENTE)

En este repositorio **todo se redacta siempre en español**:

- **Código nuevo**: variables, funciones, parámetros, tipos/interfaces, comentarios
  y logs (`logger.info`, `logger.warn`, `logger.error`, `console.*`) en español.
- **Mensajes de commit**: los prefijos convencionales (`feat:`, `fix:`, `refactor:`,
  `chore:`, …) se conservan, pero la descripción se escribe siempre en español.
- **Textos visibles para el usuario** (embeds, mensajes efímeros, errores,
  descripciones de comandos, respuestas por DM): español natural y claro.

### Excepciones (no traducir — romperían integraciones o son convención)

- Variables de entorno y `.env` (`DISCORD_TOKEN`, `DATABASE_URL`, `RIOT_API_KEY`,
  `GEMINI_API_KEY`, etc.).
- Tablas y columnas SQL de Neon (`linked_users`, `match_reports`, `ai_roast_logs`,
  `pending_digest_events`, `rank_state`, `clash_events`, `clash_rosters`,
  `clash_signups`, `custom_events`, `stack_rooms`, `tournaments`,
  `tournament_matches`, `tournament_signups`, etc.).
- Nombres de slash commands y `customId` de botones/menús ya publicados en Discord
  (`game_roles_select`, `eventos_select`, etc.) y nombres de opciones de comandos.
- Propiedades exigidas por librerías externas (`discord.js`, `pg`, `zod`, etc.) y
  claves JSON de APIs externas (Riot, OP.GG, Cloudinary, Gemini…).
- Prompts enviados a modelos de IA externos (se mantienen en inglés por la calidad
  del resultado generado).
- Préstamos técnicos consolidados del ecosistema (embed, lobby, stack, clash,
  roster, banner, cache, token, webhook, fallback, fire-and-forget, backfill,
  sweeper, guild, worker, scheduler, etc.).
- Identificadores que reflejan el esquema de la BD o contratos externos
  (`LinkedUser` ↔ `linked_users`, `MatchReportRow` ↔ `match_reports`, etc.).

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
