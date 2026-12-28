# 🤖 LoL Friends Discord Bot

Bot de Discord para un servidor privado de League of Legends entre amigos. Construido con
**TypeScript**, **discord.js v14** (Slash Commands y Embeds), **PostgreSQL** (Neon DB, vía `pg`)
y la **API oficial de Riot Games** con manejo estricto de rate limits y caché en dos niveles.

## ✨ Funcionalidades

| Comando | Descripción |
|---|---|
| `/vincular <riot_id>` | Vincula tu cuenta de Riot (`Nombre#TAG`) con tu usuario de Discord (LoL y VALORANT), guarda PUUID y marca el historial como línea base para no spamear partidas antiguas. |
| `/desvincular` | Elimina el vínculo entre tu cuenta de Riot y tu usuario de Discord (los administradores pueden desvincular a otros miembros). |
| `/buscar-equipo` | Crea una sala interactiva para buscar equipo en #chat-ligoleyen (modalidad, rol y nota; póster épico de la escuadra al llenarse). |
| `/leaderboard` | Clasifica a los amigos vinculados por rango Solo/Dúo (división, LP y winrate), con fallback a datos guardados si Riot falla. |
| `/sin-vincular` | **(Solo administradores)** Muestra los miembros humanos que aún no han vinculado su cuenta de Riot (opcionalmente envía la invitación por DM). |
| `/crear-evento` | **(Administradores)** Crea un evento programado (título, fecha DD/MM/AAAA, hora Colombia y detalles). |
| `/eventos` | **(Administradores)** Panel de eventos programados del bot (`scheduled_jobs`). |
| `/clash-aviso` | **(Administradores)** Crea un aviso de Clash con inscripción Voy/Suplente en el hub de eventos. |

> Retirados el 28/12/2026: `/partida-activa`, `/winrate-duo`, `/alertas`, `/build`,
> `/comentario` y el bloque `/setup` completo (`juegos`, `valorant`, `todo`,
> `roles-lol`, `sync-roles`). Los workers de reportes/crónicas no dependen de ellos.

### 🔥 Worker "Flameador" (segundo plano, cada 3 min)

- **Reporte post-partida**: detecta partidas Ranked nuevas no reportadas y envía un Embed al
  canal configurado con K/D/A, daño a campeones, visión, CS/min, duración y resultado, más un
  comentario sarcástico/analítico según el rendimiento (1v9, carry deutility, alimentador, etc.).
- **Rachas**: 3+ derrotas seguidas → *"Modo tilt activado: alguien quítele el teclado"*;
  3+ victorias seguidas → celebración.
- **Cambios de liga**: compara el rango actual (League-V4) con el guardado en la base de datos
  y anuncia ascensos o descensos con pésame/celebración sarcástica. Actualiza la BD.

### 🔐 Vinculación obligatoria (opcional, activable por `.env`)

- **`VERIFIED_ROLE_ID`**: cuando alguien completa `/vincular` con éxito, el bot le asigna ese
  rol automáticamente en el servidor (requiere el permiso *Gestionar roles* y que el rol esté
  por debajo del rol más alto del bot).
- **`WELCOME_CHANNEL_ID`**: canal donde se da la bienvenida a los miembros nuevos
  (`guildMemberAdd`), mencionándolos y explicándoles que deben usar `/vincular` para
  desbloquear el servidor. Si no se define, se usa `DISCORD_CHANNEL_ID`.
- **`/sin-vincular`**: comando para administradores que lista a los miembros humanos sin
  cuenta de Riot en la base de datos, mencionándolos.

> ⚠️ **Importante**: el bot usa el intent **GuildMembers**, que es privilegiado. Actívalo en el
> [Discord Developer Portal](https://discord.com/developers/applications) → tu aplicación →
> **Bot** → *Privileged Gateway Intents* → **Server Members Intent**. Sin ello, ni la
> bienvenida automática ni `/sin-vincular` funcionarán.

## 📁 Estructura

```
src/
├── index.ts              # Arranque del bot + worker
├── commands/             # Slash Commands (vincular, desvincular, buscar-equipo, leaderboard, sin-vincular, crear-evento, eventos, clash-aviso)
├── config/               # env.ts (validación Zod) y constants.ts
├── db/                   # PostgreSQL (Neon): usuarios vinculados, rangos, historial de partidas, caché
├── embeds/               # Constructores de Embeds ricos
├── scripts/
│   └── deploy-commands.ts# Registro de Slash Commands en el guild
├── services/
│   ├── riot/             # riotClient (reintentos/backoff 429), riotService (endpoints + caché)
│   ├── opgg/             # Cliente MCP público de OP.GG + parser
│   └── *.ts              # account, profile, duo, leaderboard, build, activeGame, cache, ddragon
├── types/                # Tipos de dominio (app.ts, riot.ts, bot.ts)
├── utils/                # flame, rank, streak, matchStats, duo, format, text, errors, logger
└── workers/
    └── matchWorker.ts    # Polling de partidas, rachas y cambios de liga
tests/                    # pruebas unitarias y de integración (vitest); las de BD se activan con TEST_DATABASE_URL
```

## 🚀 Puesta en marcha

### 1. Requisitos

- Node.js ≥ 22.12 (`.nvmrc` fijado a 22)
- Una aplicación de Discord con un bot y su token
- Una API Key de Riot Games (https://developer.riotgames.com)

### 2. Instalar dependencias

```bash
npm install
```

### 3. Configurar el entorno

Copia `.env.example` a `.env` y completa:

```env
DISCORD_TOKEN=***
DISCORD_CLIENT_ID=id_de_la_aplicacion
DISCORD_GUILD_ID=id_de_tu_servidor
DISCORD_CHANNEL_ID=canal_para_reportes_automaticos
VERIFIED_ROLE_ID=rol_de_verificado        # opcional; asignado al vincular
WELCOME_CHANNEL_ID=canal_de_bienvenida    # opcional; por defecto DISCORD_CHANNEL_ID
RIOT_API_KEY=rgapi-...
RIOT_PLATFORM=la1        # Latinoamérica Norte (platform routing)
RIOT_REGION=americas     # regional routing
DATABASE_URL=postgresql://usuario:clave@ep-xxxx.neon.tech/lolbot?sslmode=require
```

`DATABASE_URL` es **obligatoria** (cadena de conexión de PostgreSQL/Neon); el esquema (tablas)
se crea automáticamente al arrancar. Opcionales (con defaults sensatos): `PORT` (puerto del
healthcheck, por defecto 3000), `POLL_INTERVAL_MS` (180000 = 3 min), `MATCH_HISTORY_COUNT`,
`RIOT_MIN_REQUEST_INTERVAL_MS`, `RIOT_MAX_RETRIES`, `LOL_LOCALE`, `OPGG_MCP_URL`, `LOG_LEVEL`.

> **Nota**: el bot acepta el Riot ID en formato `Nombre#TAG` y lo divide en los dos segmentos
> que espera el endpoint oficial `Account-V1`
> (`/riot/account/v1/accounts/by-riot-id/{gameName}/{tagLine}`), que sigue siendo la forma
> documentada para cuentas con TAG.

### 4. Registrar los Slash Commands

```bash
npm run deploy-commands
```

Registra TODOS los comandos (array `src/commands/index.ts`) en el guild de
`DISCORD_GUILD_ID` vía `Routes.applicationGuildCommands` (actualización
inmediata). El propio bot lo vuelve a ejecutar en cada `ClientReady` y confirma
contra la respuesta de Discord en los logs (`Slash Commands registrados en el
guild (confirmado por Discord)`), con reintentos ante fallos transitorios.

> **Anuncio del portal web (fallback CLI):** si `/anunciar-portal` no apareciera
> en el menú (p. ej. por permisos o un deploy aún sin redesplegar), el mismo
> anuncio one-shot con `@everyone` puede publicarse desde la consola de Render:
> `npm run announce:portal` (añade `--repetir` para forzar la republicación;
> el guard one-shot vive en Neon y se comparte con el comando slash).

### 5. Encender el bot

```bash
# Desarrollo (recarga automática con tsx)
npm run dev

# Producción
npm run build
npm start
```

Al iniciar verás `Bot conectado a Discord` y `Worker de partidas iniciado`. El worker revisa
las partidas cada 3 minutos; los reportes, rachas y ascensos/descensos llegan al canal
`DISCORD_CHANNEL_ID`.

## ☁️ Despliegue en Render

El bot expone un **servidor HTTP de healthcheck** (Node `http`) en `0.0.0.0` usando el puerto
de `process.env.PORT` (Render lo inyecta; por defecto `3000`). Responde `200 OK` con
`{"status":"ok"}` en `GET /` y `GET /health`, ideal para el *health check* y el *keep-alive*.

Para desplegar en Render (Web Service o Background Worker):

- **Build command**: `npm install && npm run build`
- **Start command**: `npm start`
- **Environment variables**: todas las del `.env` (incluida `DATABASE_URL` de Neon).
- **Health check path**: `/health`

> El puerto de healthcheck se abre antes de conectar la base de datos, de modo que Render
> detecta el servicio rápidamente incluso si Neon tarda en "despertar" (cold start).

## 🧪 Verificación

```bash
npm run typecheck   # tsc --noEmit
npm run build       # compila a dist/
npm test            # pruebas unitarias (vitest); las de BD se omiten sin TEST_DATABASE_URL
```

Smoke tests contra el build compilado (no requieren una BD activa):

```bash
node scripts/smoke-db.mjs      # carga el módulo PostgreSQL y confirma métodos async
node scripts/smoke-health.mjs  # levanta el healthcheck y verifica 200 {"status":"ok"}
```

Para correr las pruebas de integración contra PostgreSQL real:

```bash
TEST_DATABASE_URL=postgresql://... npm test
```

## 🛡️ Rate limits y caché

- Todas las peticiones a Riot pasan por una cola serializada con espaciado mínimo entre requests.
- Los 429/5xx se reintentan con **backoff exponencial + jitter**, respetando `Retry-After`.
- Caché en dos niveles (Map LRU en memoria + tabla PostgreSQL) con TTL por tipo de dato:
  cuentas 24 h, invocadores 5 min, rangos 2 min, maestrías 10 min, ids de partidas 30 s,
  detalles de partida 30 días, Data Dragon 24 h, builds OP.GG 6 h.
- Las llamadas concurrentes a la misma clave comparten una única promesa (no hay stampede).

## 📝 Notas

- Las partidas con menos de 5 minutos se tratan como remake y no se reportan.
- Al vincular, el historial actual se marca como **línea base**: solo se notifican partidas
  nuevas a partir de ese momento.
- Si el worker no puede enviar un reporte, lo reintenta en el siguiente ciclo (máximo
  `RIOT_MAX_RETRIES` intentos registrados en `last_error`).
