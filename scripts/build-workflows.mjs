// Writes the two workflow files that n8n imports.
import { mkdirSync, writeFileSync } from 'node:fs';

const pg = { postgres: { id: 'labPostgres00001', name: 'Lab Postgres' } };
const API = 'http://127.0.0.1:5691/grants';

const node = (name, type, typeVersion, x, y, parameters, extra = {}) =>
  ({ id: name.toLowerCase().replace(/\W+/g, '-'), name, type: `n8n-nodes-base.${type}`, typeVersion, position: [x, y], parameters, ...extra });

const sql = (name, x, y, query, values) =>
  node(name, 'postgres', 2.6, x, y, { operation: 'executeQuery', query, options: values ? { queryReplacement: values } : {} }, { credentials: pg });

const grant = (x, y) => node('Grant Access', 'httpRequest', 4.2, x, y, {
  method: 'POST', url: API, sendHeaders: true,
  headerParameters: { parameters: [{ name: 'Idempotency-Key', value: '={{ $json.event_id }}' }] },
  sendBody: true, specifyBody: 'json',
  jsonBody: '={{ JSON.stringify({ event_id: $json.event_id, email: $json.email, product: $json.product }) }}',
  options: { timeout: 5000 },
}, { retryOnFail: true, maxTries: 3, waitBetweenTries: 500, onError: 'continueErrorOutput' });

const done = (x, y) => sql('Mark Done', x, y,
  "UPDATE purchases SET status = 'done', done_at = now() WHERE event_id = $1 AND status = 'pending'", '={{ [$json.event_id] }}');

const link = (...pairs) => pairs.reduce((c, [from, to]) => {
  c[from] ??= { main: [[]] };
  c[from].main[0].push({ node: to, type: 'main', index: 0 });
  return c;
}, {});

mkdirSync(new URL('../workflows/', import.meta.url), { recursive: true });
const save = (id, name, nodes, connections) => writeFileSync(new URL(`../workflows/${id}.json`, import.meta.url),
  JSON.stringify([{ id, name, nodes, connections, active: false, settings: { executionOrder: 'v1' } }], null, 2) + '\n');

// 1. Store first, answer second, process third.
save('labIngest0000001', 'Purchase intake', [
  node('Purchase Webhook', 'webhook', 2, 0, 0, { httpMethod: 'POST', path: 'purchase', responseMode: 'responseNode', options: {} }, { webhookId: 'lab-purchase' }),
  sql('Store Event', 220, 0,
    'WITH ins AS (INSERT INTO purchases (event_id, email, product, amount) VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING RETURNING 1) ' +
    'SELECT $1::text AS event_id, $2::text AS email, $3::text AS product, EXISTS (SELECT 1 FROM ins) AS is_new',
    '={{ [$json.body.event_id, $json.body.email, $json.body.product, $json.body.amount] }}'),
  node('Acknowledge', 'respondToWebhook', 1.1, 440, 0, { respondWith: 'json', responseBody: '={{ JSON.stringify({ received: $json.event_id, is_new: $json.is_new }) }}', options: {} }),
  node('New Event?', 'if', 2.2, 660, 0, { conditions: {
    options: { caseSensitive: true, typeValidation: 'strict', version: 2 }, combinator: 'and',
    conditions: [{ id: 'new', leftValue: '={{ $json.is_new }}', rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
  }, options: {} }),
  grant(880, 0), done(1100, 0),
], link(['Purchase Webhook', 'Store Event'], ['Store Event', 'Acknowledge'], ['Acknowledge', 'New Event?'], ['New Event?', 'Grant Access'], ['Grant Access', 'Mark Done']));

// 2. Anything still pending after 20 s (crashed worker, API down) is claimed again.
save('labSweeper000001', 'Stuck purchase sweeper', [
  node('Every 10 Seconds', 'scheduleTrigger', 1.2, 0, 0, { rule: { interval: [{ field: 'seconds', secondsInterval: 10 }] } }),
  sql('Claim Stuck', 220, 0,
    "UPDATE purchases SET claimed_at = now(), swept = swept + 1 WHERE event_id IN (SELECT event_id FROM purchases WHERE status = 'pending' " +
    "AND claimed_at < now() - interval '20 seconds' ORDER BY claimed_at LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING event_id, email, product"),
  // With no rows the Postgres node still emits { success: true }, so check for a real event before calling the API.
  node('Anything Stuck?', 'if', 2.2, 440, 0, { conditions: {
    options: { caseSensitive: true, typeValidation: 'strict', version: 2 }, combinator: 'and',
    conditions: [{ id: 'has-event', leftValue: '={{ $json.event_id }}', rightValue: '', operator: { type: 'string', operation: 'exists', singleValue: true } }],
  }, options: {} }),
  grant(660, 0), done(880, 0),
], link(['Every 10 Seconds', 'Claim Stuck'], ['Claim Stuck', 'Anything Stuck?'], ['Anything Stuck?', 'Grant Access'], ['Grant Access', 'Mark Done']));
