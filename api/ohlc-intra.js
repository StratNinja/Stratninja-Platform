// On-demand INTRADAY OHLC for the native chart popups (lightweight-charts).
//
// Unlike /api/ohlc (which serves the pre-built DAILY store from Supabase), intraday has to be FRESH, so this
// fetches straight from the data provider (Massive — Polygon-compatible REST) for the ONE symbol+timeframe
// being viewed, and leans on Vercel's shared edge cache (~3 min) so the provider is hit about once per
// (symbol, tf) per cache window across ALL viewers — not once per chart per viewer. Only symbols/timeframes a
// trader actually opens are ever fetched, so this is cheap even though it covers the whole universe.
//
// SECURITY: the provider key is read from a server-side env var and used only in this function's outbound
// fetch URL. It is NEVER sent to the browser, never logged, and the edge cache is keyed on the PUBLIC request
// URL (sym+tf), not the upstream URL — so the key can't leak through the cache either.
import { gzipSync } from "zlib";

const MASSIVE_KEY = process.env.MASSIVE_API_KEY || "";
const MASSIVE_BASE = process.env.MASSIVE_BASE || "https://api.massive.com";

// client timeframe label → aggregate minutes (the Massive/Polygon "multiplier" on the "minute" timespan).
// Covers every intraday TF the scanner/popups can open (incl. the Strat oddballs 65/130/195). Both "2h"/"2H"
// spellings are accepted since the popups use the uppercase-H labels.
const TF_MIN = {
  "15m": 15, "30m": 30, "60m": 60, "65m": 65,
  "2h": 120, "2H": 120, "130m": 130, "3h": 180, "3H": 180, "195m": 195, "4h": 240, "4H": 240,
};
const MAX_BARS = 700;   // plenty for a popup chart; keeps the payload small
function round2(x) { return x == null ? x : Math.round(x * 100) / 100; }

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") { res.status(204).end(); return; }

  const sym = String((req.query && req.query.sym) || "").toUpperCase().replace(/[^A-Z0-9.\-]/g, "").slice(0, 12);
  const tf = String((req.query && req.query.tf) || "").trim();
  const mult = TF_MIN[tf];
  if (!sym || !mult) { res.setHeader("Cache-Control", "no-store"); res.status(400).json({ error: "bad_params" }); return; }
  // no key configured → tell the client clearly so it falls back to a TradingView iframe (never a broken chart).
  if (!MASSIVE_KEY) { res.setHeader("Cache-Control", "no-store"); res.status(503).json({ error: "no_key" }); return; }

  // lookback window: ~1.6× the interval-in-minutes as calendar days → a few hundred bars (clamped 10..420).
  const days = Math.min(420, Math.max(10, Math.round(mult * 1.6)));
  const to = new Date();
  const frm = new Date(to.getTime() - days * 86400000);
  const d = x => x.toISOString().slice(0, 10);
  const url = MASSIVE_BASE + "/v2/aggs/ticker/" + encodeURIComponent(sym) + "/range/" + mult + "/minute/" +
    d(frm) + "/" + d(to) + "?adjusted=true&sort=asc&limit=50000&apiKey=" + encodeURIComponent(MASSIVE_KEY);

  try {
    const r = await fetch(url);
    if (!r.ok) { res.setHeader("Cache-Control", "no-store"); res.status(502).json({ error: "upstream_" + r.status }); return; }
    const j = await r.json();
    const results = (j && j.results) || [];
    // compact → [t_seconds, o, h, l, c, v]; lightweight-charts intraday wants UNIX SECONDS (provider gives ms).
    let bars = results.map(a => [Math.floor(a.t / 1000), round2(a.o), round2(a.h), round2(a.l), round2(a.c), Math.round(a.v || 0)]);
    if (bars.length > MAX_BARS) bars = bars.slice(-MAX_BARS);
    const payload = JSON.stringify({ sym, tf, bars, updated: new Date().toISOString() });
    res.setHeader("Content-Type", "application/json");
    // intraday → short edge cache (~3 min fresh) + stale-while-revalidate so it stays snappy between refreshes.
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=180, stale-while-revalidate=600");
    const gz = gzipSync(Buffer.from(payload));
    res.setHeader("Content-Encoding", "gzip");
    res.status(200).send(gz);
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    res.status(500).json({ error: "fetch_failed", detail: String((e && e.message) || e) });
  }
}
