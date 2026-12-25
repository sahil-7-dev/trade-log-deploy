// Keep-awake job tests: runs api/keep-alive.js against a fake Supabase and
// checks the schedule in vercel.json fits Vercel's free plan. Run: npm test
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.SUPABASE_URL = 'https://example.supabase.co/rest/v1/'; // stray path on purpose
process.env.SUPABASE_ANON_KEY = 'anon-key\n';
delete process.env.CRON_SECRET;
const handler = require('../api/keep-alive');

// no real waiting between retries
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, 0, ...args);
console.error = () => {};
const log = console.log;

let calls = [];
let answer; // (url, attempt) => { status, body } or throws
global.fetch = async (url, opts) => {
  calls.push({ url, ...opts });
  const { status, body } = answer(url, calls.length);
  return { ok: status < 400, status, json: async () => body };
};

async function run({ method = 'GET', headers = {} } = {}) {
  calls = [];
  const out = { headers: {} };
  const res = {
    setHeader(k, v) { out.headers[k] = v; },
    status(s) { out.status = s; return this; },
    json(b) { out.body = b; return this; },
  };
  console.log = () => {};
  try { await handler({ method, headers }, res); } finally { console.log = log; }
  return out;
}

(async () => {
  const NOW = '2026-12-25T10:00:00+00:00';

  answer = () => ({ status: 200, body: NOW });
  let r = await run();
  assert.deepStrictEqual([r.status, r.body], [200, { ok: true, lastPing: NOW }]);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, 'POST', 'must be a POST: a GET runs read-only and cannot write');
  assert.strictEqual(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/keep_alive_ping');
  assert.strictEqual(calls[0].headers.apikey, 'anon-key');
  assert.strictEqual(r.headers['Cache-Control'], 'no-store');
  console.log('✓ writes one ping, never cached');

  answer = (url, n) => { if (n < 3) throw new Error('fetch failed'); return { status: 200, body: NOW }; };
  r = await run();
  assert.strictEqual(r.status, 200);
  assert.strictEqual(calls.length, 3);
  console.log('✓ tries again after a network error');

  answer = () => ({ status: 540, body: {} });
  r = await run();
  assert.strictEqual(r.status, 500);
  assert.strictEqual(calls.length, 3);
  assert.match(r.body.error, /540.*Resume project/);
  console.log('✓ paused project → failure that says how to resume');

  answer = url => url.includes('rpc/') ? { status: 404, body: { code: 'PGRST202' } } : { status: 200, body: [] };
  r = await run();
  assert.strictEqual(r.status, 500);
  assert.match(r.body.error, /2026-12-25-keep-awake\.sql/);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].method, 'GET');
  console.log('✓ SQL not run yet → still reads, and says what is missing');

  answer = () => ({ status: 200, body: NOW });
  process.env.CRON_SECRET = 's3cret';
  r = await run();
  assert.strictEqual(r.status, 401);
  assert.strictEqual(calls.length, 0);
  r = await run({ headers: { authorization: 'Bearer s3cret' } });
  assert.strictEqual(r.status, 200);
  delete process.env.CRON_SECRET;
  r = await run({ method: 'POST' });
  assert.strictEqual(r.status, 405);
  console.log('✓ with CRON_SECRET set, only Vercel gets in; GET only');

  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
  const crons = vercel.crons.filter(c => c.path === '/api/keep-alive');
  assert.ok(crons.length >= 3, 'a few runs a day');
  // Vercel's free plan refuses to deploy anything more often than once a day
  // per entry, so minute and hour must both be plain numbers
  crons.forEach(c => assert.match(c.schedule, /^\d{1,2} \d{1,2} \* \* \*$/));
  assert.strictEqual(new Set(crons.map(c => c.schedule)).size, crons.length);
  console.log(`✓ vercel.json runs it ${crons.length} times a day, each entry once a day`);

  // With cleanUrls on, Vercel serves app.html only as /app: a rewrite to
  // "/app.html" makes every /app/<page> address a 404 when opened directly
  if (vercel.cleanUrls) vercel.rewrites.forEach(r => assert.ok(!/\.html$/.test(r.destination), `${r.source} → ${r.destination}`));
  console.log('✓ page addresses are written the way Vercel expects');

  console.log('\nALL KEEP-ALIVE TESTS PASSED');
})().catch(e => { console.log = log; console.log('FAILED:', e.message); process.exit(1); });
