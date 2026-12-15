// Stands in for a course platform: 100-250 ms per call, 5% of calls fail with a 503.
import { createServer } from 'node:http';

let s;
const reset = () => { s = { calls: 0, failed: 0, repeats: 0, grants: new Map() }; };
reset();

createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.method === 'GET') return send(200, { calls: s.calls, failed: s.failed, repeats: s.repeats, granted: [...s.grants.keys()] });
  if (req.method === 'DELETE') { reset(); return send(200, {}); }
  let raw = '';
  req.on('data', d => (raw += d)).on('end', () => setTimeout(() => {
    s.calls++;
    if (Math.random() < 0.05) { s.failed++; return send(503, { error: 'busy' }); }
    const b = JSON.parse(raw), key = req.headers['idempotency-key'];
    if (s.grants.has(key)) s.repeats++; else s.grants.set(key, b.email);
    send(200, { event_id: b.event_id, granted: true });
  }, 100 + Math.random() * 150));
}).listen(5691, '127.0.0.1', () => console.log('fake course API on 5691'));
