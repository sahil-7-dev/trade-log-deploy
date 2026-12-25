# Binance Futures Sync

TradeLog syncs your **Binance USDⓈ-M futures** trades the same way it syncs Bybit. Every position becomes one trade: opened, partly closed and closed. Fees and funding come from Binance's own figures. Both exchanges run through one engine and one Sync button.

Code: `api/_exchange-binance.js` (Binance adapter), `api/_exchange-engine.js` (shared matching engine), `api/exchange-sync.js` (Sync button endpoint), `api/bybit-cron.js` (optional sync while the app is closed; syncs every linked exchange).

---

## Setup (about 5 minutes, free)

1. **Open your USDⓈ-M Futures account first.** In the Binance app: Derivatives → USDⓈ-M Futures. According to Binance's FAQ, a key created **before** the futures account was opened can't read futures data, and you'd have to make a new key.
2. **Create the API key.** Binance → Profile → **API Management** → Create API → *System generated* → name it `TradeLog` → confirm with 2FA.
3. **Permissions: keep only "Enable Reading".** Leave every trading permission off (Futures, Spot & Margin, withdrawals). Syncing only reads. IP access can stay **Unrestricted**: Binance allows unrestricted keys only for reading, which is exactly this case.
4. **Copy the API key and the Secret key.** Binance shows the secret only once.
5. **Add both to Vercel.** Project → Settings → Environment Variables (Production + Preview):
   - `BINANCE_API_KEY` = the API key
   - `BINANCE_API_SECRET` = the secret key

   Then **redeploy**. Vercel only applies new env vars to new deployments.
6. **Check it in TradeLog.** Settings → **Exchanges**: Binance shows **Linked**. Press **↧ Import last 90 days** once to bring in your recent history. From then on, the normal **⟳ Sync** button and auto-sync read the last 7 days each time.

`TRADELOG_SYNC_USER_ID` must already be set (it's the same setting the Bybit sync uses), so only your own login can sync.

---

## Settings → Exchanges

Each exchange has one tick, saved with **Save settings**:

- **Sync trades:** include this exchange when syncing. It's on by default; turn it off to pause one exchange without removing its key. The optional cron sync follows this setting too.

---

## How the Binance sync works

Bybit offers a ready-made "closed positions" list, but Binance doesn't. So the adapter rebuilds each position from your **fills** (account trade list):

1. It reads your open positions **first** (`/fapi/v3/positionRisk`), then finds every symbol you traded in the window from your income history (`/fapi/v1/income`: commission, realized P&L, funding).
2. For each symbol it reads the fills (`/fapi/v1/userTrades`) and works backwards from today's position. If a position was already open when the window starts, it fetches older weeks until it finds where that position opened (at most 3 months back).
3. It replays the fills in order:
   - A fill **against** the position closes all or part of it.
   - A fill **with** the position opens or adds to it.
   - One fill can close a long **and** open a short (one-way mode). The two halves are handled separately.
4. Each close's **entry price** comes from Binance's own realized P&L, so it matches what Binance shows.
5. Each close's **fees** are its own commission, plus its share of the opening commission, plus the funding paid while the position was open. That makes "net P&L" mean the same as Bybit's closed P&L.
6. The shared engine then does what it already does for Bybit:
   - Partial closes stay on the same Open trade.
   - The final close turns that trade into Closed with the averaged exit.
   - Re-syncing changes nothing.
   - Your notes are kept.

**Supported:** one-way and hedge mode (a long and a short on the same symbol are tracked as two trades), USDT and USDC margin, positions held for weeks, and accounts with thousands of fills (requests are split automatically).

**Limits worth knowing:**
- **3 months of history.** Binance only keeps fills and income for 3 months, so older trades can't be synced; use CSV import for those.
- **BNB-paid fees count as $0.** If "pay fees with BNB" is on, those fees have no USDT value in the API. P&L is still right, but fees are understated.
- **Positions open longer than 3 months:** their opening fee and open date can't be found. The date shows as the earliest day Binance still has, and the opening fee is missed.
- **Coin-margined (COIN-M) futures and spot aren't synced.** This is USDⓈ-M futures only.

---

## API key expiry

- **Bybit:** several third-party guides report that Bybit keys **without an IP restriction expire after about 90 days**. If Bybit sync suddenly says the key is invalid, create a new key and update `BYBIT_API_KEY` / `BYBIT_API_SECRET` in Vercel.
- **Binance:** a read-only key without an IP restriction is allowed. However, according to Binance's FAQ, **any permission beyond reading (such as futures trading) requires an IP restriction**.

None of these rules come from an official policy page we could confirm, so check the key's status in each exchange's API Management page.
