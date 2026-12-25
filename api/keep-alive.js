// ═══════════════════════════════════════════════════════════════════════════
// Keep Supabase awake. Supabase pauses a free project after about 7 days of
// low database activity, so Vercel calls this on a schedule (see "crons" in
// vercel.json) and it makes one tiny real write, whether or not anyone has
// opened the app.
//
// It calls keep_alive_ping() (sql/migrations/2026-12-25-keep-awake.sql),
// which only updates one row in its own table. It never touches trades,
// balances or any other user data, and needs only the public anon key.
//
// Open /api/keep-alive in a browser to check it: { ok: true, lastPing: ... }
//
// CRON_SECRET is optional here: when it's set in Vercel, only Vercel's own
// scheduled calls (which send it automatically) are accepted. Without it the
// address is open, which is harmless: all anyone can do is update that row.
// ═══════════════════════════════════════════════════════════════════════════

// Self-contained on purpose (no shared helpers), so nothing else in api/ can
// break it. Only the origin of SUPABASE_URL is used, in case it was pasted
// with a path like /rest/v1/ on the end.
const anonKey = () => (process.env.SUPABASE_ANON_KEY || '').trim();
function supabaseOrigin() {
  try { return new URL((process.env.SUPABASE_URL || '').trim()).origin; } catch { return ''; }
}

const ATTEMPTS = 3; // Vercel doesn't retry a failed scheduled run, so do it here
const RETRY_DELAY_MS = 2000;
const TIMEOUT_MS = 12000;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function callSupabase(method, path, body) {
  const key = anonKey();
  return fetch(`${supabaseOrigin()}/rest/v1/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'apikey': key, 'Authorization': `Bearer ${key}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function ping() {
  let problem = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await wait(RETRY_DELAY_MS);
    try {
      const res = await callSupabase('POST', 'rpc/keep_alive_ping', {});
      if (res.ok) return { lastPing: await res.json() };
      const err = await res.json().catch(() => ({}));
      if (res.status === 404 && err.code === 'PGRST202') {
        // The SQL hasn't been run yet. A read is still better than nothing,
        // but report a failure so the missing step gets noticed.
        await callSupabase('GET', 'user_settings?select=user_id&limit=1').catch(() => null);
        return { problem: 'Setup not finished: run sql/migrations/2026-12-25-keep-awake.sql in Supabase → SQL Editor' };
      }
      problem = `Supabase answered ${res.status}${err.message ? `: ${err.message}` : ''}`;
    } catch (e) {
      problem = `Supabase did not answer (${e.message})`;
    }
  }
  return { problem: `${problem}. If the project is paused: Supabase dashboard → your project → Resume project` };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store'); // every call must reach the database
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  if (!supabaseOrigin() || !anonKey()) {
    return res.status(500).json({ ok: false, error: 'SUPABASE_URL / SUPABASE_ANON_KEY not configured in Vercel' });
  }

  const result = await ping();
  if (result.problem) {
    console.error('[keep-alive] Failed:', result.problem);
    return res.status(500).json({ ok: false, error: result.problem });
  }
  console.log('[keep-alive] ok', result.lastPing);
  return res.status(200).json({ ok: true, lastPing: result.lastPing });
};
