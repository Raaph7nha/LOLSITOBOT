// Smoke test: valida que el módulo PostgreSQL compilado carga en runtime
// (importación ESM de pg + setTypeParser de BIGINT) sin conectar a una BD.
import { BotDatabase } from '../dist/db/database.js';

const db = new BotDatabase('postgresql://usuario:clave@localhost:5432/lolbot');
console.log('BotDatabase instanciada OK');
console.log('init:', typeof db.init, '| close:', typeof db.close);
console.log(
  'métodos async:',
  ['listLinkedUsers', 'getMatchReport', 'saveRankState', 'getCacheEntry']
    .map((m) => `${m}=${typeof db[m] === 'function' && db[m].constructor.name === 'AsyncFunction'}`)
    .join(', '),
);

await db.close().catch(() => undefined);
console.log('DB_SMOKE_OK');
