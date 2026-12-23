import { Collection } from 'discord.js';
import type { SlashCommand } from '../types/bot.js';
import { command as alertas } from './alertas.js';
import { command as anunciarPortal } from './anunciar-portal.js';
import { command as build } from './build.js';
import { command as buscarTeam } from './buscar-team.js';
import { command as buscarEquipo } from './buscar-equipo.js';
import { command as clashAviso } from './clash-aviso.js';
import { command as comentario } from './comentario.js';
import { command as crearEvento } from './crear-evento.js';
import { command as deslink } from './desvincular.js';
import { command as eventos } from './eventos.js';
import { command as leaderboard } from './leaderboard.js';
import { command as migrarGaleria } from './migrar-galeria.js';
import { command as panelRoles } from './panel-roles.js';
import { command as activeGame } from './partida-activa.js';
import { command as profile } from './perfil.js';
import { command as reporteSemanal } from './reporte-semanal.js';
import { command as unlinked } from './sin-vincular.js';
import { command as syncRoles } from './sync-roles.js';
import { command as setupJuegos } from './setup-juegos.js';
import { command as stacks } from './stacks.js';
import { command as link } from './vincular.js';
import { command as duo } from './winrate-duo.js';

export const commands: readonly SlashCommand[] = [
  alertas,
  anunciarPortal,
  link,
  deslink,
  profile,
  duo,
  build,
  comentario,
  leaderboard,
  activeGame,
  unlinked,
  buscarTeam,
  buscarEquipo,
  clashAviso,
  crearEvento,
  reporteSemanal,
  syncRoles,
  panelRoles,
  setupJuegos,
  eventos,
  stacks,
  migrarGaleria,
];

export const commandCollection = new Collection<string, SlashCommand>(
  commands.map((command) => [command.data.name, command]),
);
