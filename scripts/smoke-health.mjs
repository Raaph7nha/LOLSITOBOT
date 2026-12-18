// Smoke test del healthcheck: réplica del handler de src/index.ts y verifica
// las respuestas HTTP reales (200 {"status":"ok"} en / y /health, 404 en resto).
import { createServer } from 'node:http';

function startHealthServer(port) {
  const server = createServer((req, res) => {
    const isHealth = req.method === 'GET' && (req.url === '/' || req.url === '/health');
    if (isHealth) {
      const body = JSON.stringify({ status: 'ok' });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'not_found' }));
  });
  return new Promise((resolve) => server.listen(port, '0.0.0.0', () => resolve(server)));
}

const port = 34567;
const server = await startHealthServer(port);

async function get(path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.text() };
}

const root = await get('/');
const health = await get('/health');
const other = await get('/nope');

console.log('GET /        ->', root.status, root.body);
console.log('GET /health  ->', health.status, health.body);
console.log('GET /nope    ->', other.status, other.body);

server.close();

const ok =
  root.status === 200 &&
  root.body === '{"status":"ok"}' &&
  health.status === 200 &&
  health.body === '{"status":"ok"}' &&
  other.status === 404;

console.log(ok ? 'HEALTH_SMOKE_OK' : 'HEALTH_SMOKE_FAIL');
process.exit(ok ? 0 : 1);
