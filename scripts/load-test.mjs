// node scripts/load-test.mjs [--events 1000] [--concurrency 50] [--kill-worker]
// Exits 1 if any purchase is lost, still pending, or missing from the database.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : Number(process.argv[i + 1]); };
const EVENTS = arg('events', 1000), CONC = arg('concurrency', 50), KILL = process.argv.includes('--kill-worker');
const lab = new URL('../.lab/', import.meta.url).pathname;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const db = q => execFileSync('psql', ['-h', '127.0.0.1', '-p', '5440', '-U', 'lab', '-d', 'shop', '-AtqX', '-c', q], { encoding: 'utf8' }).trim();
const api = method => fetch('http://127.0.0.1:5691/grants', { method }).then(r => r.json());

db('TRUNCATE purchases');
await api('DELETE');

const run = Date.now().toString(36);
const events = Array.from({ length: EVENTS }, (_, i) => ({
  event_id: `evt_${run}_${i}`, email: `student${i}@example.com`,
  product: ['starter', 'pro', 'vip'][i % 3], amount: [9700, 29700, 99700][i % 3],
}));
// Payment providers repeat webhooks, so every 10th event is sent twice.
const queue = events.flatMap((e, i) => (i % 10 === 0 ? [e, e] : [e]));
const total = queue.length, acked = new Set(), ack = [];
let sent = 0, resent = 0, gaveUp = 0, killed = false;

async function deliver(e) {
  for (let n = 0; n < 8; n++) {
    const t = performance.now();
    try {
      const r = await fetch('http://127.0.0.1:5690/webhook/purchase', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(e), signal: AbortSignal.timeout(15000),
      });
      const b = await r.json();
      if (r.ok && b.received === e.event_id) { ack.push(performance.now() - t); acked.add(e.event_id); return; }
    } catch { /* timeout or bad answer: send again */ }
    resent++;
    await sleep(Math.min(500 * 2 ** n, 8000)); // like a payment provider: no 200, try again later
  }
  gaveUp++;
}

const t0 = performance.now();
await Promise.all(Array.from({ length: CONC }, async () => {
  while (queue.length) {
    const e = queue.shift();
    if (KILL && !killed && ++sent > total * 0.4) {
      killed = true;
      process.kill(-Number(readFileSync(lab + 'worker1.pid', 'utf8')), 'SIGKILL');
      console.log(`worker 1 killed (SIGKILL) at request ${sent} of ${total}`);
    }
    await deliver(e);
  }
}));
const sendSecs = (performance.now() - t0) / 1000;

let pending;
const limit = Date.now() + 240000;
while ((pending = Number(db("SELECT count(*) FROM purchases WHERE status <> 'done'"))) && Date.now() < limit) await sleep(1000);
const allSecs = (performance.now() - t0) / 1000;

const [stored, done, swept] = db("SELECT count(*), count(*) FILTER (WHERE status = 'done'), count(*) FILTER (WHERE swept > 0) FROM purchases").split('|').map(Number);
const g = await api('GET'), granted = new Set(g.granted);
ack.sort((a, b) => a - b);
const pct = p => Math.round(ack[Math.floor((ack.length - 1) * p)]);
const lost = events.filter(e => !granted.has(e.event_id)).length;

console.log(JSON.stringify({
  events: EVENTS, requests_incl_duplicates: total, concurrency: CONC, worker_killed: killed,
  acknowledged: acked.size, never_acknowledged: gaveUp, resent_by_sender: resent,
  ack_ms_p50: pct(0.5), ack_ms_p95: pct(0.95), ack_ms_max: pct(1),
  send_seconds: +sendSecs.toFixed(1), all_done_seconds: +allSecs.toFixed(1),
  stored, done, pending, recovered_by_sweeper: swept,
  api_calls: g.calls, api_503s: g.failed, api_repeat_calls_absorbed: g.repeats,
  students_with_access: granted.size, lost,
}, null, 2));
process.exit(lost || pending || stored !== EVENTS ? 1 : 0);
