// Smoke test: carga los módulos de /buscar-team compilados y verifica el registro.
import { commandCollection, commands } from '../dist/commands/index.js';
import { TeamLobbyService } from '../dist/services/teamLobbyService.js';
import { ScoutingService, formatEnemyRank } from '../dist/services/scoutingService.js';
import {
  DEFAULT_TEAM_POLL_INTERVAL_MS,
  TeamMatchWorker,
} from '../dist/workers/teamMatchWorker.js';

console.log('comandos:', commands.map((c) => c.data.name).join(', '));
console.log('tiene buscar-team:', commandCollection.has('buscar-team'));

const bt = commandCollection.get('buscar-team');
const json = bt?.data.toJSON();
console.log('buscar-team nombre:', json?.name);
console.log('opciones:', (json?.options ?? []).map((o) => o.name).join(', '));

// Instanciación con dependencias falsas (no conecta nada).
const svc = new TeamLobbyService({});
console.log('TeamLobbyService.list():', Array.isArray(svc.list()));
console.log('intervalo team worker (ms):', DEFAULT_TEAM_POLL_INTERVAL_MS);
console.log('formatEnemyRank unranked:', formatEnemyRank({ tier: null, division: null, leaguePoints: 0, wins: 0, losses: 0 }));

console.log(typeof ScoutingService, typeof TeamMatchWorker);
console.log('TEAM_SMOKE_OK');
