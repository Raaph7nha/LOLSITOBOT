// Smoke test de las mejoras: carga los módulos compilados y verifica la lógica clave.
import { commandCollection, commands } from '../dist/commands/index.js';
import { MatchWorker } from '../dist/workers/matchWorker.js';
import { TeamMatchWorker } from '../dist/workers/teamMatchWorker.js';
import {
  handleInviteAll,
  handleSelectInvite,
} from '../dist/commands/sin-vincular.js';
import { buildGroupMatchReportEmbed } from '../dist/embeds/matchReportEmbed.js';
import { classifyRankChange } from '../dist/utils/rank.js';
import { getStreakAlert, getScapegoatLine } from '../dist/utils/flame.js';
import { buildPersonalInviteText } from '../dist/utils/dmReminder.js';
import { parseRiotId } from '../dist/utils/text.js';

console.log('comandos:', commands.map((c) => c.data.name).join(', '));
console.log('tiene sin-vincular:', commandCollection.has('sin-vincular'));
console.log('handlers:', typeof handleInviteAll, typeof handleSelectInvite);
console.log('workers:', typeof MatchWorker, typeof TeamMatchWorker);
console.log('buildGroupMatchReportEmbed:', typeof buildGroupMatchReportEmbed);

// TAG con espacios dobles → colapsa a espacio simple.
console.log('parseRiotId espacios:', JSON.stringify(parseRiotId('KtadorDKalista#x  ZOE')));

// Clasificación de descensos.
const gold3 = { puuid: 'p', queueType: 'RANKED_SOLO_5x5', tier: 'GOLD', division: 'III', leaguePoints: 50, wins: 0, losses: 0 };
const gold4 = { ...gold3, division: 'IV' };
const silver1 = { ...gold3, tier: 'SILVER', division: 'I', leaguePoints: 10 };
const gold3lp10 = { ...gold3, leaguePoints: 10 };
console.log('demotion división:', classifyRankChange(gold3, gold4)?.kind);
console.log('caída de liga:', classifyRankChange(gold3, silver1)?.kind);
console.log('pérdida de LP:', classifyRankChange(gold3, gold3lp10)?.kind);

// Racha + culpable.
console.log('streak tilt:', getStreakAlert({ kind: 'loss', count: 4 })?.title);
console.log('scapegoat:', typeof getScapegoatLine({ deaths: 12, kills: 1, assists: 0, kda: 0.08, damageShare: 0.04, win: false }));
console.log('invite personalizado:', buildPersonalInviteText('ApodoX').includes('ApodoX'));

console.log('SMOKE_TURN20_OK');
