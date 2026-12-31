import { Collection } from 'discord.js';
import type { SlashCommand } from '../types/bot.js';
import { command as buscarEquipo } from './buscar-equipo.js';
import { command as clashAviso } from './clash-aviso.js';
import { command as crearEvento } from './crear-evento.js';
import { command as desvincular } from './desvincular.js';
import { command as eventos } from './eventos.js';
import { command as leaderboard } from './leaderboard.js';
import { command as perfil } from './perfil.js';
import { command as perfilBio } from './perfil-bio.js';
import { command as sinVincular } from './sin-vincular.js';
import { command as vincular } from './vincular.js';

/**
 * Registro ÚNICO de slash commands activos del bot. El arreglo `commands` lo
 * consumen `registerGuildCommands` (PUT guild-scoped en el arranque del bot y
 * en `npm run deploy-commands`), de modo que Discord queda siempre sincronizado
 * con este listado: los comandos retirados del arreglo desaparecen del guild al
 * re-registrar.
 *
 * Retirados (28/12/2026): `/partida-activa`, `/winrate-duo`, `/alertas`,
 * `/build`, `/comentario` y el bloque `/setup` completo (`juegos`, `valorant`,
 * `todo`, `roles-lol`, `sync-roles`). Los workers de reportes/crónicas NO
 * dependían de estos comandos (consumen servicios: `roastService`,
 * `valorantWorker`, `gameHubSetupService` para botones de panel, etc.).
 *
 * Añadido (28/12/2026): `/perfil` — carta de perfil multi-juego (LoL y/o
 * VALORANT según los juegos vinculados del miembro).
 *
 * Añadido (29/12/2026): `/publicar-panel-vinculacion` (solo admins) — panel
 * interactivo de vinculación estilo HeimerBot (embed + FAQ + botones
 * `Vincular cuenta` / `Ver cuentas` / `Actualizar datos`; el flujo efímero
 * vive en `services/panelVinculacionService.ts`).
 *
 * Retirado (29/12/2026): `/publicar-panel-vinculacion` del registro público —
 * ahora el panel interactivo de vinculación se publica desde el panel web
 * `/admin` (acción `publicar_panel_vinculacion` de `/api/admin/discord/actions`,
 * que reutiliza los builders de `services/panelVinculacionService.ts`). El
 * archivo del comando se conserva como referencia, pero ya NO se registra en
 * Discord para mantener la barra `/` limpia de comandos de administración.
 *
 * Añadido (30/12/2026): `/perfil-bio` — gestión de la descripción pública del
 * perfil comunitario (sección `/perfiles` del portal web LIGOLEYEN); el texto
 * se sanea con `sanearDescripcionPerfil` y se guarda en
 * `linked_users.profile_bio`.
 */
export const commands: readonly SlashCommand[] = [
  buscarEquipo,
  clashAviso,
  crearEvento,
  desvincular,
  eventos,
  leaderboard,
  perfil,
  perfilBio,
  sinVincular,
  vincular,
];

export const commandCollection = new Collection<string, SlashCommand>(
  commands.map((command) => [command.data.name, command]),
);
