// ═══════════════════════════════════════════════════════════════════════════
// Exchange sync engine — turns any exchange's positions and closes into
// TradeLog trades. Each exchange has a small adapter (_exchange-bybit.js,
// _exchange-binance.js) that fetches its data and hands it over in ONE common
// shape; everything about matching opens to closes, partial closes, scale-ins,
// stale rows and idempotency lives here, once, for every exchange.
//
// The adapter contract (see _exchanges.js for the registry):
//   id, name                        'bybit', 'Bybit'
//   linked()                        true when its API keys are set on the server
//   snapshot({ lookbackDays })      → { open: [OpenPosition], closed: [Close] }
//     It must read open positions BEFORE closes (see step 1 below).
//
//   OpenPosition { symbol, side: 'Long'|'Short', idx, qty, notional, avgPrice,
//                  openedAt (ms), openedAtExact (false if only a lower bound) }
//     notional = qty × average entry price (entry-side $ value)
//   Close        { id, symbol, side: 'Long'|'Short' (the POSITION's side), idx,
//                  closedAt (ms), entryValue, exitValue, avgEntry, avgExit,
//                  netPnl (after trading fees + funding), mergeRef }
//     id must be stable across syncs; mergeRef is the same for every close of
//     one position (used to fold closes of an untracked position together).
//
// Leading underscore: Vercel never turns this file into its own /api route.
// ═══════════════════════════════════════════════════════════════════════════

// Every currently-open position gets a deterministic key so we can find it
// again on a later poll and either (a) recognize it's still open — skip, or
// (b) recognize it just closed — update that same row instead of leaving an
// orphaned "Open" row and inserting a second "Closed" one.
// Buy/Sell (not Long/Short) keeps the keys of rows synced before adapters.
function openKeyFor(exchange, symbol, side, idx) {
  return `${exchange}-open:${symbol}:${side === 'Long' ? 'Buy' : 'Sell'}:${idx}`;
}

// Exchange timestamps are epoch ms. Trade dates are calendar days in the
// user's own timezone (offset in minutes east of UTC, e.g. 330 for IST) —
// a plain toISOString() would file a 2am IST close under the previous day.
function toLocalDate(ms, tzOffsetMinutes) {
  return new Date(Number(ms) + tzOffsetMinutes * 60000).toISOString().slice(0, 10);
}

// Entry prices from the same position agree to well within this; a
// different position that happens to reuse the same open key almost never
// does. Guards against merging a close into the wrong row.
function sameEntry(a, b) {
  const x = parseFloat(a), y = parseFloat(b);
  return y > 0 && Math.abs(x - y) / y < 0.005;
}

function appendNote(existing, note) {
  return existing ? `${existing}\n${note}` : note;
}

const round2 = n => parseFloat(n.toFixed(2));
const toIso = ms => new Date(Number(ms)).toISOString();
// Total fees across a trade's fills (trading + funding, from the exchange's own P&L)
const sumFees = closes => round2(closes.reduce((s, f) => s + (f.fee || 0), 0));

const staleNote = name => `No longer open on ${name} — its close was not matched. Check for a separate closed copy of this trade before keeping it.`;

function syncNote(name, closes, merged) {
  const exchangePnl = closes.reduce((s, f) => s + (f.exchangePnl || 0), 0);
  const how = merged ? ` (merged across ${closes.length} closes)` : '';
  return `Synced from ${name}${how} · exchange-reported P&L (incl. fees): $${exchangePnl.toFixed(2)}`;
}

/**
 * dbFetch(method, path, body) — caller supplies this, already carrying the
 * right Supabase credentials (a user's session token for the manual button,
 * or the service_role key for the unattended cron path). This function
 * doesn't know or care which one it's given.
 *
 * A position is ONE trade row for its whole life. Partial closes are kept
 * as fills in that row's `closes` and only shrink its open size — the row
 * stays Open (out of the stats) until the final close, which sets exit to
 * the size-weighted average of every fill and size back to the original.
 */
async function syncExchange(adapter, dbFetch, userId, { tzOffsetMinutes = 0, lookbackDays } = {}) {
  const ex = adapter.id, name = adapter.name;
  let imported = 0, updated = 0;

  // The adapter snapshots open positions FIRST. Anything still tracked as
  // open afterwards that isn't in this snapshot (and wasn't matched to a
  // close below) is definitively closed — taking the snapshot before reading
  // closes means a position closing mid-sync can never be misjudged that way.
  const snap = await adapter.snapshot({ lookbackDays });
  const positionsByKey = new Map(snap.open.map(p => [openKeyFor(ex, p.symbol, p.side, p.idx), p]));
  // Oldest first, so fills apply in the order they happened and the final
  // close is the last one applied.
  const closedList = [...snap.closed].sort((a, b) => a.closedAt - b.closedAt);

  // Idempotency: a close already in the journal — as a trade of its own
  // (external_id) or as a fill inside a trade (closes[].id) — must never be
  // applied again. Without this, re-syncing after a partial close shrank the
  // open size a second time, and the "remaining" size then looked fully
  // closed: the trade was closed early and a duplicate Open row created.
  const known = await dbFetch('GET', `trades?user_id=eq.${userId}&source=eq.${ex}&select=external_id,closes`);
  const recorded = new Set();
  for (const r of known || []) {
    if (r.external_id) recorded.add(r.external_id);
    for (const f of r.closes || []) recorded.add(`${ex}-closed:${f.id}`);
  }
  const pending = closedList.filter(t => !recorded.has(`${ex}-closed:${t.id}`));

  const closeKey = t => openKeyFor(ex, t.symbol, t.side, t.idx);
  // Pending closes that belong to the currently open position p (same key,
  // happened after p was opened) — i.e. partial closes of p not yet applied.
  const pendingCloseOf = (key, p) => pending.filter(t => closeKey(t) === key && t.closedAt >= p.openedAt);

  // 1. Open positions — make sure each has exactly one tracked row, sized as
  //    it was BEFORE any of its pending partial closes (step 2 applies them).
  for (const [key, p] of positionsByKey) {
    const positionValue = p.notional;
    const pendingClosed = pendingCloseOf(key, p).reduce((s, t) => s + t.entryValue, 0);
    const existing = await dbFetch(
      'GET',
      `trades?user_id=eq.${userId}&external_id=eq.${encodeURIComponent(key)}&select=id,created_at,size,original_size,notes`
    );
    let row = Array.isArray(existing) && existing.length > 0 ? existing[0] : null;

    // The tracked row is from an OLDER position that reused this key (the
    // exchange opened this one after the row was written) — its close was
    // missed. Retire it so the current position gets its own row below.
    // Only trustworthy when the adapter knows the exact open time.
    if (row && p.openedAtExact !== false && p.openedAt > new Date(row.created_at).getTime()) {
      await dbFetch('PATCH', `trades?id=eq.${row.id}`, {
        external_id: `${ex}-stale:${row.id}`,
        notes: appendNote(row.notes, staleNote(name)),
      });
      updated++;
      row = null;
    }

    if (row) {
      // Same position, scaled into since it was last synced: the average
      // entry and position value both move, so follow them, and grow
      // original_size by the added amount so the final close still blends
      // over the whole position.
      const trackedSize = parseFloat(row.size);
      const added = positionValue - (trackedSize - pendingClosed);
      if (added > trackedSize * 0.005) {
        const originalSize = row.original_size != null ? parseFloat(row.original_size) : trackedSize;
        await dbFetch('PATCH', `trades?id=eq.${row.id}`, {
          entry: p.avgPrice,
          size: round2(trackedSize + added),
          original_size: round2(originalSize + added),
        });
        updated++;
      }
      continue;
    }

    const fullSize = round2(positionValue + pendingClosed);
    await dbFetch('POST', 'trades?on_conflict=user_id,external_id', [{
      user_id: userId,
      date: toLocalDate(p.openedAt, tzOffsetMinutes),
      symbol: p.symbol,
      type: 'Crypto',
      dir: p.side,
      entry: p.avgPrice,
      exit: null,
      size: fullSize,
      original_size: fullSize,
      realized_exit_value: 0,
      closes: [],
      opened_at: toIso(p.openedAt),
      sl: null, tp: null,
      source: ex,
      external_id: key,
    }]);
    imported++;
  }

  // 2. Closes not yet in the journal, oldest first.
  const mergedThisRun = new Map(); // untracked closes of one position → the row they were imported into
  for (const t of pending) {
    const key = closeKey(t);
    const dir = t.side;
    const closedDate = toLocalDate(t.closedAt, tzOffsetMinutes);
    const closedNotional = t.entryValue; // entry-side $ THIS close took off the position
    const exitValue = t.exitValue;       // exit-side $ THIS close realized
    const fill = {
      id: t.id,
      date: closedDate,
      exit: t.avgExit,
      size: round2(closedNotional),
      pnl: round2(dir === 'Long' ? exitValue - closedNotional : closedNotional - exitValue),
      exchangePnl: round2(t.netPnl),
    };
    // The exchange's net P&L is after trading + funding fees; the difference
    // from the price-move P&L is what this close cost in fees.
    fill.fee = round2(fill.pnl - fill.exchangePnl);

    const existing = await dbFetch(
      'GET',
      `trades?user_id=eq.${userId}&external_id=eq.${encodeURIComponent(key)}&select=id,entry,size,original_size,realized_exit_value,notes,closes`
    );
    // While the position is open, its row (just ensured in step 1) owns every
    // close since it opened. Once it's gone from the exchange, only accept a
    // row with the same entry — never fold a close into some unrelated old row.
    const p = positionsByKey.get(key);
    const candidate = Array.isArray(existing) && existing.length > 0 ? existing[0] : null;
    const row = candidate && (p
      ? t.closedAt >= p.openedAt
      : sameEntry(candidate.entry, t.avgEntry)) ? candidate : null;

    if (row) {
      const trackedSize = parseFloat(row.size);
      const originalSize = row.original_size != null ? parseFloat(row.original_size) : trackedSize;
      const cumExitValue = parseFloat(row.realized_exit_value || 0) + exitValue;
      const closes = [...(row.closes || []), fill];
      // Small tolerance for float rounding — exchanges' notional figures
      // rarely land on an exact match even for a genuine full close.
      const isFullClose = closedNotional >= trackedSize * 0.99;

      if (isFullClose) {
        // Sizes are entry-side notional (qty × entry) and exit values are
        // qty × exit, so total exit value ÷ original size is the exit/entry
        // RATIO — multiply by entry for the size-weighted average exit price.
        // Size goes back to the original so Postgres's P&L covers the whole
        // position. User notes on the open trade are kept.
        const blendedExit = parseFloat(row.entry) * cumExitValue / originalSize;
        await dbFetch('PATCH', `trades?id=eq.${row.id}`, {
          exit: parseFloat(blendedExit.toFixed(12)),
          date: closedDate,
          size: originalSize,
          original_size: originalSize,
          realized_exit_value: round2(cumExitValue),
          closes,
          fees: sumFees(closes),
          closed_at: toIso(t.closedAt),
          external_id: `${ex}-closed:${t.id}`,
          notes: appendNote(row.notes, syncNote(name, closes, closes.length > 1)),
        });
      } else {
        // Partial close — stays the same Open trade: shrink the open size,
        // record the fill. Stats ignore it until the final close.
        await dbFetch('PATCH', `trades?id=eq.${row.id}`, {
          size: round2(trackedSize - closedNotional),
          original_size: originalSize,
          realized_exit_value: round2(cumExitValue),
          closes,
          fees: sumFees(closes),
        });
      }
      updated++;
      continue;
    }

    // Not tracked: the position opened and closed entirely between syncs.
    // Several closes of it in one batch (partials then final) share a key
    // and a mergeRef — fold them into one trade.
    const mergeKey = `${key}|${t.mergeRef}`;
    const prev = mergedThisRun.get(mergeKey);
    if (prev) {
      prev.size += closedNotional;
      prev.exitValue += exitValue;
      prev.closes.push(fill);
      await dbFetch('PATCH', `trades?user_id=eq.${userId}&external_id=eq.${encodeURIComponent(prev.externalId)}`, {
        exit: parseFloat((prev.entry * prev.exitValue / prev.size).toFixed(12)),
        date: closedDate,
        size: round2(prev.size),
        original_size: round2(prev.size),
        realized_exit_value: round2(prev.exitValue),
        closes: prev.closes,
        fees: sumFees(prev.closes),
        closed_at: toIso(t.closedAt),
        notes: syncNote(name, prev.closes, true),
      });
      continue;
    }

    const externalId = `${ex}-closed:${t.id}`;
    const entry = t.avgEntry;
    await dbFetch('POST', 'trades?on_conflict=user_id,external_id', [{
      user_id: userId,
      date: closedDate, symbol: t.symbol, type: 'Crypto', dir,
      entry,
      exit: t.avgExit,
      size: round2(closedNotional),
      realized_exit_value: round2(exitValue),
      closes: [fill],
      fees: fill.fee,
      closed_at: toIso(t.closedAt),
      sl: null, tp: null,
      source: ex,
      external_id: externalId,
      notes: syncNote(name, [fill], false),
    }]);
    mergedThisRun.set(mergeKey, { externalId, entry, size: closedNotional, exitValue, closes: [fill] });
    imported++;
  }

  // 3. Rows still tracked as open whose position is gone from the exchange
  //    and whose close didn't match above. Retire their open key so they can
  //    never absorb some future position's close by mistake.
  const tracked = await dbFetch(
    'GET',
    `trades?user_id=eq.${userId}&external_id=like.${encodeURIComponent(`${ex}-open:*`)}&select=id,external_id,notes`
  );
  for (const row of tracked || []) {
    if (positionsByKey.has(row.external_id)) continue;
    await dbFetch('PATCH', `trades?id=eq.${row.id}`, {
      external_id: `${ex}-stale:${row.id}`,
      notes: appendNote(row.notes, staleNote(name)),
    });
    updated++;
  }

  return { imported, updated };
}

// The frontend build (scripts/build.js) already strips any accidental
// trailing path/slash from SUPABASE_URL before it reaches the browser — this
// project has hit that exact misconfiguration before (a stray "/rest/v1/"
// baked into the raw env var breaks every request built from it, silently,
// since the resulting URL is just wrong rather than obviously invalid). The
// serverless functions read process.env.SUPABASE_URL directly, so they apply
// the same protection here.
function normalizedSupabaseUrl() {
  const raw = process.env.SUPABASE_URL;
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(raw).replace(/\/+$/, '');
  }
}

// API keys pasted into Vercel's env var UI often carry an invisible trailing
// space or newline, which silently changes every signature ("signature
// mismatch" with no other symptom) — always trim.
const envKey = name => (process.env[name] || '').trim();

module.exports = { syncExchange, openKeyFor, normalizedSupabaseUrl, envKey };
