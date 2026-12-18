import { Collection } from 'discord.js';
import type { SlashCommand } from '../types/bot.js';
import { command as agendaBot } from './agenda-bot.js';
import { command as build } from './build.js';
import { command as buscarTeam } from './buscar-team.js';
import { command as clashAviso } from './clash-aviso.js';
import { command as configCanal } from './config-canal.js';
import { command as deslink } from './desvincular.js';
import { command as leaderboard } from './leaderboard.js';
import { command as ofertasSkins } from './ofertas-skins.js';
import { command as organizarServerLol } from './organizar-server-lol.js';
import { command as panelRoles } from './panel-roles.js';
import { command as activeGame } from './partida-activa.js';
import { command as profile } from './perfil.js';
import { command as reporteSemanal } from './reporte-semanal.js';
import { command as unlinked } from './sin-vincular.js';
import { command as syncRoles } from './sync-roles.js';
import { command as torneo1v1 } from './torneo-1v1.js';
import { command as link } from './vincular.js';
import { command as duo } from './winrate-duo.js';

export const commands: readonly SlashCommand[] = [
  link,
  deslink,
  profile,
  duo,
  build,
  leaderboard,
  activeGame,
  unlinked,
  buscarTeam,
  clashAviso,
  ofertasSkins,
  torneo1v1,
  reporteSemanal,
  agendaBot,
  configCanal,
  organizarServerLol,
  syncRoles,
  panelRoles,
];

export const commandCollection = new Collection<string, SlashCommand>(
  commands.map((command) => [command.data.name, command]),
);
