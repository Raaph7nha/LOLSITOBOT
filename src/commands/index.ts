import { Collection } from 'discord.js';
import type { SlashCommand } from '../types/bot.js';
import { command as alertas } from './alertas.js';
import { command as build } from './build.js';
import { command as buscarEquipo } from './buscar-equipo.js';
import { command as clashAviso } from './clash-aviso.js';
import { command as comentario } from './comentario.js';
import { command as crearEvento } from './crear-evento.js';
import { command as desvincular } from './desvincular.js';
import { command as eventos } from './eventos.js';
import { command as leaderboard } from './leaderboard.js';
import { command as partidaActiva } from './partida-activa.js';
import { command as perfil } from './perfil.js';
import { command as sinVincular } from './sin-vincular.js';
import { command as setupCommand } from './setup.js';
import { command as vincular } from './vincular.js';
import { command as duo } from './winrate-duo.js';

export const commands: readonly SlashCommand[] = [
  alertas,
  build,
  buscarEquipo,
  clashAviso,
  comentario,
  crearEvento,
  desvincular,
  eventos,
  leaderboard,
  partidaActiva,
  sinVincular,
  setupCommand,
  vincular,
  duo,
];

export const commandCollection = new Collection<string, SlashCommand>(
  commands.map((command) => [command.data.name, command]),
);
