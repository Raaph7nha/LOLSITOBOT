import { Collection } from 'discord.js';
import type { SlashCommand } from '../types/bot.js';
import { command as buscarEquipo } from './buscar-equipo.js';
import { command as clashAviso } from './clash-aviso.js';
import { command as crearEvento } from './crear-evento.js';
import { command as desvincular } from './desvincular.js';
import { command as eventos } from './eventos.js';
import { command as leaderboard } from './leaderboard.js';
import { command as perfil } from './perfil.js';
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
 */
export const commands: readonly SlashCommand[] = [
  buscarEquipo,
  clashAviso,
  crearEvento,
  desvincular,
  eventos,
  leaderboard,
  perfil,
  sinVincular,
  vincular,
];

export const commandCollection = new Collection<string, SlashCommand>(
  commands.map((command) => [command.data.name, command]),
);
