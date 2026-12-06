// StratNinja — PUBLIC LIVE status API.
//   GET            → public: current live status (+ throttled Cloudflare reconcile)
//   POST  (admin)  → set title / description / mode / scheduled_at / platforms
//
// is_live is NEVER settable by a client. It is written only here (CF reconcile)
// and by api/live-webhook.js, both with the service-role key. Admin POST can set
// presentation + 'mode' (auto|offline|soon) but NOT is_live.
//
// Secrets (Vercel env, server only — NEVER in the browser/logs):
//   SUPABASE_SERVICE_ROLE_KEY   privileged Supabase write (bypasses RLS)
//   CF_ACCOUNT_ID               Cloudflare account id      (for the reconcile GET)
//   CF_STREAM_API_TOKEN         Cloudflare token, Stream:Read (reconcile GET)
//   CF_PUBLIC_INPUT_ID          the PUBLIC live input uid
//   CF_CUSTOMER_CODE            the "customer-<CODE>" stream subdomain (PUBLIC value)
// (SUPABASE_URL / SUPABASE_ANON_KEY as in api/giveaway.js.)

const SUPA_URL = process.env.SUPABASE_URL || "https://iujeekdtimlmgwzzlauj.supabase.co";
const SVC = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const ANON = process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Iml1amVla2R0aW1sbWd3enpsYXVqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODMxODg5NTcsImV4cCI6MjA5ODc2NDk1N30.LLF0AJ3rx4Y3NBeLuki6lF6FEPZSWGrTnNsaWWT7ov4";
const ADMIN_EMAIL = "koriatmanagement@gmail.com";

// .trim() — a stray space/newline pasted into an env var would make a bad URL or an invalid
// Authorization header value, which makes fetch() THROW (the "fetch_threw" we saw). Trimming fixes that.
const CF_ACCOUNT = (process.env.CF_ACCOUNT_ID || "").trim();
const CF_TOKEN = (process.env.CF_STREAM_API_TOKEN || "").trim();
const CF_INPUT = (process.env.CF_PUBLIC_INPUT_ID || "").trim();
const CF_CLOSED = (process.env.CF_CLOSED_INPUT_ID || "").trim();   // COMMUNITY (requireSignedURLs) input
const CF_CODE = (process.env.CF_CUSTOMER_CODE || "").trim();

// PREVIEW-ONLY read-only test mode. Vercel sets VERCEL_ENV automatically ("production" on the
// Production deployment), so this can NEVER be true in Production — no way to enable it by accident.
// In this mode /api/live serves live/offline straight from the Cloudflare API with ZERO Supabase
// reads/writes, and every admin write is refused. Lets us validate /live on a Preview deploy
// without the Production service-role key.
const TEST_MODE = process.env.VERCEL_ENV === "preview";

const RECONCILE_MS = 90000;          // when LIVE: verify an ongoing stream against CF at most once per 90s (cheap)
const OFFLINE_RECONCILE_MS = 15000;  // when OFFLINE: check more often (~15s) so a NEW broadcast is detected fast
const CF_TIMEOUT_MS = 6000;   // abort the Cloudflare status fetch if it hangs past this
const MAX_LIVE_MS = (Number(process.env.LIVE_MAX_HOURS) || 12) * 3600000;  // safety cap on an unconfirmed LIVE
const ROW_ID = "public";

// Cloudflare live-input status values (from result.status.current.state).
const LIVE_STATES = { connected: 1, reconnected: 1 };                 // → LIVE
const OFFLINE_STATES = {                                              // → OFFLINE (not live, but known)
  disconnected: 1, reconnecting: 1, client_disconnect: 1, ttl_exceeded: 1,
  failed_to_connect: 1, failed_to_reconnect: 1, new_configuration_accepted: 1,
};

function sb(path, opts) {
  opts = opts || {};
  return fetch(SUPA_URL + "/rest/v1/" + path, Object.assign({}, opts, {
    headers: Object.assign({ apikey: SVC, Authorization: "Bearer " + SVC, "Content-Type": "application/json" }, opts.headers || {}),
  }));
}
async function getRow() {
  const r = await sb("live_status?id=eq." + ROW_ID + "&select=*");
  const a = await r.json().catch(() => []);
  return Array.isArray(a) ? a[0] : null;
}
async function patchRow(fields) {
  return sb("live_status?id=eq." + ROW_ID, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(fields) })
    .then(r => r.json()).then(a => (Array.isArray(a) ? a[0] : null)).catch(() => null);
}

// ============================================================================
// Scheduled-live AUTO-SIMULCAST (CF Output → dedicated YouTube key).
// Driven from the reconcile below (the PROVEN live/offline signal — the CF webhook
// is not relied upon). When the input goes live we create the Cloudflare Output that
// forwards to the scheduled live's dedicated YouTube key, so the planned broadcast goes
// live by itself with NO manual key-paste. Torn down when the input goes offline.
// Reuses CF_ACCOUNT_ID + CF_STREAM_API_TOKEN (Stream:Edit) + the YT_* secrets — no new creds.
// ============================================================================
const YT_CLIENT_ID = (process.env.YT_CLIENT_ID || "").trim();
const YT_CLIENT_SECRET = (process.env.YT_CLIENT_SECRET || "").trim();
const YT_REFRESH_TOKEN = (process.env.YT_REFRESH_TOKEN || "").trim();
const CF_AUTO = !!(CF_ACCOUNT && CF_TOKEN && YT_CLIENT_ID && YT_CLIENT_SECRET && YT_REFRESH_TOKEN);

function inputVisibility(inputId) {
  if (inputId && inputId === CF_INPUT) return "public";
  if (inputId && CF_CLOSED && inputId === CF_CLOSED) return "community";
  return null;
}
async function ytAccessToken() {
  try {
    const body = new URLSearchParams({ client_id: YT_CLIENT_ID, client_secret: YT_CLIENT_SECRET, refresh_token: YT_REFRESH_TOKEN, grant_type: "refresh_token" });
    const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.access_token) { console.warn("[sched-cf] YT token refresh failed " + JSON.stringify({ http: r.status })); return null; }
    return j.access_token;
  } catch (e) { console.warn("[sched-cf] YT token threw"); return null; }
}
async function ytStreamInfo(tok, streamId) {
  try {
    const r = await fetch("https://www.googleapis.com/youtube/v3/liveStreams?part=cdn&id=" + encodeURIComponent(streamId), { headers: { Authorization: "Bearer " + tok } });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !Array.isArray(j.items) || !j.items[0]) return null;
    const info = (j.items[0].cdn && j.items[0].cdn.ingestionInfo) || {};
    return { stream_key: info.streamName || "", ingest_url: info.ingestionAddress || "" };
  } catch (e) { return null; }
}
// Read a broadcast's lifecycle state; END it (transition→complete, KEEPS the recording) if it's on air.
// Returns "completed" | "already" | "skip" | "fail". Used to auto-stop a YouTube broadcast whose feed
// has stopped, so it doesn't linger "live" (with no feed) until manually ended in YouTube Studio.
async function ytBroadcastState(tok, broadcastId) {
  try {
    const r = await fetch("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=status&id=" + encodeURIComponent(broadcastId), { headers: { Authorization: "Bearer " + tok } });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !Array.isArray(j.items) || !j.items[0]) return "";
    return (j.items[0].status && j.items[0].status.lifeCycleStatus) || "";
  } catch (e) { return ""; }
}
async function ytCompleteBroadcast(tok, broadcastId) {
  try {
    const st = await ytBroadcastState(tok, broadcastId);
    if (st === "complete" || st === "revoked") return "already";
    if (st !== "live" && st !== "liveStarting") return "skip";
    const r = await fetch("https://www.googleapis.com/youtube/v3/liveBroadcasts/transition?part=status&broadcastStatus=complete&id=" + encodeURIComponent(broadcastId),
      { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" } });
    if (!r.ok) { console.warn("[sched-cf] YT transition complete failed " + JSON.stringify({ http: r.status })); return "fail"; }
    return "completed";
  } catch (e) { console.warn("[sched-cf] YT complete threw"); return "fail"; }
}
async function cfCreateOutput(inputId, url, streamKey) {
  if (!(CF_ACCOUNT && CF_TOKEN && inputId && url && streamKey)) return null;
  try {
    const r = await fetch("https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/stream/live_inputs/" + inputId + "/outputs",
      { method: "POST", headers: { Authorization: "Bearer " + CF_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ url: url, streamKey: streamKey, enabled: true }) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.success || !j.result || !j.result.uid) {
      console.warn("[sched-cf] CF output.create failed " + JSON.stringify({ http: r.status, code: j && j.errors && j.errors[0] && j.errors[0].code }));
      return null;
    }
    return j.result.uid;
  } catch (e) { console.warn("[sched-cf] CF output.create threw"); return null; }
}
async function cfDeleteOutput(inputId, outputId) {
  if (!(CF_ACCOUNT && CF_TOKEN && inputId && outputId)) return;
  try {
    await fetch("https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/stream/live_inputs/" + inputId + "/outputs/" + outputId,
      { method: "DELETE", headers: { Authorization: "Bearer " + CF_TOKEN } });
  } catch (e) { /* best-effort */ }
}
// Wire the scheduled live on this input to its YouTube Output. ATOMIC claim (cf_output_id: null → "pending")
// so concurrent viewer polls can't each create a duplicate Output. Released back to null if creation fails.
async function activateScheduledOutput(inputId) {
  if (!CF_AUTO) return;
  const vis = inputVisibility(inputId); if (!vis) return;
  const lo = new Date(Date.now() - 6 * 3600000).toISOString();
  const hi = new Date(Date.now() + 2 * 3600000).toISOString();
  const q = "scheduled_lives?select=id,youtube_stream_id,scheduled_start" +
    "&visibility=eq." + vis + "&status=in.(scheduled,live)&youtube_stream_id=not.is.null&cf_output_id=is.null" +
    "&scheduled_start=gte." + encodeURIComponent(lo) + "&scheduled_start=lte." + encodeURIComponent(hi) +
    "&order=scheduled_start.desc&limit=10";
  const rows = await sb(q).then(r => r.json()).catch(() => []);
  if (!Array.isArray(rows) || !rows.length) return;                // no scheduled live now → ad-hoc stream, leave it
  const now = Date.now();
  rows.sort((a, b) => Math.abs(new Date(a.scheduled_start).getTime() - now) - Math.abs(new Date(b.scheduled_start).getTime() - now));
  const row = rows[0];
  // atomic claim — only the first request flips cf_output_id from null to a placeholder
  const claim = await sb("scheduled_lives?id=eq." + row.id + "&cf_output_id=is.null",
    { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ cf_output_id: "pending" }) })
    .then(r => r.json()).catch(() => []);
  if (!Array.isArray(claim) || !claim.length) return;              // someone else already claimed it
  const tok = await ytAccessToken();
  const info = tok ? await ytStreamInfo(tok, row.youtube_stream_id) : null;
  const uid = (info && info.stream_key) ? await cfCreateOutput(inputId, info.ingest_url || "rtmp://a.rtmp.youtube.com/live2", info.stream_key) : null;
  await sb("scheduled_lives?id=eq." + row.id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ cf_output_id: uid || null, updated_at: new Date().toISOString() }) });
  if (uid) console.warn("[sched-cf] activated output for scheduled live " + row.id + " on " + vis);
}
async function cleanupScheduledOutputs(inputId) {
  if (!CF_AUTO) return;
  const vis = inputVisibility(inputId); if (!vis) return;
  const rows = await sb("scheduled_lives?select=id,cf_output_id&visibility=eq." + vis + "&cf_output_id=not.is.null&limit=20").then(r => r.json()).catch(() => []);
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (row.cf_output_id && row.cf_output_id !== "pending") await cfDeleteOutput(inputId, row.cf_output_id);
    await sb("scheduled_lives?id=eq." + row.id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ cf_output_id: null, updated_at: new Date().toISOString() }) });
  }
}

// Retire scheduled lives marked "live" (🔴) once their broadcast is over, so a finished live stops
// lingering in the admin list with a stale "🔴 חי" badge. "Over" = the input for its visibility is
// confirmed OFFLINE, or its start time is well in the past (backstop for the OTHER input / a missed
// signal). A scheduled live that is actually on air is never auto-set to status "live", so this can
// never end a broadcast in progress. Status-only — NEVER touches YouTube or Cloudflare, so recordings
// are preserved (unlike cancel/delete). Best-effort: a failure never breaks the reconcile.
const LIVE_STALE_MS = 3 * 3600000;
async function endFinishedLives(reconciledInput, inputIsLive) {
  try {
    const vis = inputVisibility(reconciledInput);
    const staleISO = new Date(Date.now() - LIVE_STALE_MS).toISOString();
    let q = "scheduled_lives?status=eq.live";
    if (vis && !inputIsLive) {
      // this visibility's input is offline → ITS live rows are done; plus any 3h-stale live row (other input).
      q += "&or=(visibility.eq." + vis + ",scheduled_start.lt." + encodeURIComponent(staleISO) + ")";
    } else {
      // this input is live (or unknown): only retire clearly-stale live rows (won't touch an on-air one).
      q += "&scheduled_start=lt." + encodeURIComponent(staleISO);
    }
    await sb(q, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "ended", updated_at: new Date().toISOString() }) });
  } catch (e) { /* best-effort — never breaks the reconcile */ }
}

// Auto-stop a scheduled live's YouTube broadcast once its FEED has really stopped, so it doesn't sit
// "live" with no feed until manually ended in YouTube Studio. enableAutoStop=false on the broadcast
// means YouTube never ends it itself — this is what ends it. GRACE-GUARDED: only fires after the public
// input has been offline for YT_STOP_GRACE_MS, so a brief OBS/network reconnect never kills the stream
// (the public live_status row's updated_at marks the offline flip, and a reconnect resets it). KEEPS the
// recording (transition→complete, not delete). Best-effort; idempotent (clears youtube_broadcast_id once
// stopped, and ytCompleteBroadcast re-checks state, so it never double-acts). Public input only — the
// grace is measured from the public offline flip; community lives use the manual "סיים" button.
// 30min BACKSTOP only. Adi ends a live with the manual "סיים" button; this auto-stop is just a safety
// net for a truly abandoned broadcast (host walked away). A long window keeps the planned broadcast —
// and its ingest address in the admin panel — alive through setup and short OBS/network drops, so Adi
// can still grab the YouTube key for a manual Cloudflare Output if the auto-simulcast hasn't kicked in.
// (Was 2min — which silently ended a live mid-setup and made its address vanish from the admin panel.)
const YT_STOP_GRACE_MS = 30 * 60000;
async function autoStopStaleYouTube(reconciledInput, offlineMs) {
  if (!CF_AUTO) return;
  if (!(offlineMs >= YT_STOP_GRACE_MS)) return;
  if (inputVisibility(reconciledInput) !== "public") return;
  const lo = new Date(Date.now() - 24 * 3600000).toISOString();   // 24h backstop: catch a stale broadcast even if the reconcile poke was down (server outage) when the feed ended
  const rows = await sb("scheduled_lives?select=id,youtube_broadcast_id&visibility=eq.public" +
    "&status=in.(live,ended)&youtube_broadcast_id=not.is.null&scheduled_start=gte." + encodeURIComponent(lo) + "&limit=10")
    .then(r => r.json()).catch(() => []);
  if (!Array.isArray(rows) || !rows.length) return;
  const tok = await ytAccessToken(); if (!tok) return;
  for (const row of rows) {
    if (!row.youtube_broadcast_id) continue;
    const st = await ytCompleteBroadcast(tok, row.youtube_broadcast_id);
    // once it's stopped (or already complete), clear the handle so later cycles don't re-check it.
    // youtube_watch_url stays, so the VOD link is preserved; only the API handle is dropped.
    if (st === "completed" || st === "already") {
      await sb("scheduled_lives?id=eq." + row.id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ youtube_broadcast_id: null, updated_at: new Date().toISOString() }) });
      if (st === "completed") console.warn("[sched-cf] auto-stopped stale YouTube broadcast for " + row.id);
    }
  }
}

async function verifyAdmin(req) {
  const auth = req.headers.authorization || req.headers.Authorization || "";
  if (!auth) return false;
  try {
    const r = await fetch(SUPA_URL + "/auth/v1/user", { headers: { apikey: ANON, Authorization: auth } });
    if (!r.ok) return false;
    const u = await r.json();
    return ((u && u.email) || "").toLowerCase() === ADMIN_EMAIL;
  } catch (e) { return false; }
}

// Ask Cloudflare for the live input's REAL current status.
// Endpoint (official): GET /accounts/{account_id}/stream/live_inputs/{live_input_id}  (needs Stream:Read).
// Always returns a structured result (never null): { ok:true, live, status } on success, or
// { ok:false, reason, http?, code? } on failure — so callers can surface a DIAGNOSABLE reason instead
// of a blind "cf_unreachable". Logs ONLY the HTTP status / CF error code / failure type — never the
// token, the Authorization header, or any secret.
async function cfLiveStatus(inputId) {
  inputId = inputId || CF_INPUT;   // default to the PUBLIC input (back-compat); community passes the closed one
  if (!(CF_ACCOUNT && CF_TOKEN && inputId)) {
    console.warn("[live] CF not configured (account/token/input missing in this environment)");
    return { ok: false, reason: "not_configured" };
  }
  // Pre-flight: a control char (CR/LF/…) INSIDE the token makes an invalid Authorization header value,
  // which makes fetch() throw a synchronous TypeError (the 0ms "fetch_threw"). Whitespace inside an id
  // breaks the URL. .trim() only fixes the edges, so catch an INTERNAL bad char here and name the field
  // (no value is ever logged/returned).
  const badField = /[\x00-\x1f\x7f]/.test(CF_TOKEN) ? "token" : /\s/.test(CF_ACCOUNT) ? "account" : /\s/.test(inputId) ? "input" : "";
  if (badField) {
    console.warn("[live] CF env value has invalid characters inside it " + JSON.stringify({ field: badField }));
    return { ok: false, reason: "invalid_env", field: badField };
  }
  const url = "https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/stream/live_inputs/" + inputId;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CF_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { Authorization: "Bearer " + CF_TOKEN }, signal: ctrl.signal });
    let j = null; try { j = await r.json(); } catch (e) {}   // response-parse failure is handled below, NOT as a fetch throw
    const ms = Date.now() - t0;
    if (!r.ok || !j || !j.success) {
      const code = (j && j.errors && j.errors[0] && j.errors[0].code);
      console.warn("[live] CF live_inputs GET failed " + JSON.stringify({ http: r.status, cf_code: code != null ? code : null, success: j ? !!j.success : null, ms }));
      return { ok: false, reason: "api_error", http: r.status, code: code != null ? code : null };
    }
    // Real Cloudflare shape: result.status = { current: { state, reason, ... }, history: [...] }.
    // (Verified against the live response: current.state = "connected" / "disconnected", etc.)
    const status = j.result && j.result.status;
    const state = (status && status.current && status.current.state) || "";
    if (!state) return { ok: true, live: false, status: "idle" };              // never streamed / no current state → offline
    if (LIVE_STATES[state]) return { ok: true, live: true, status: state };     // connected / reconnected → LIVE
    if (OFFLINE_STATES[state]) return { ok: true, live: false, status: state }; // disconnected / failure states → offline
    return { ok: true, live: false, unknown: true, status: state };            // recognized API, UNRECOGNIZED state → UNKNOWN
  } catch (e) {
    const name = (e && e.name) || "Error";                 // AbortError = our timeout; TypeError = bad URL/header value
    const causeCode = (e && e.cause && e.cause.code) || null;   // undici network cause, e.g. ENOTFOUND (DNS), UND_ERR_...
    const reason = name === "AbortError" ? "timeout" : "fetch_threw";
    console.warn("[live] CF live_inputs GET threw " + JSON.stringify({ type: name, reason, cause_code: causeCode, ms: Date.now() - t0 }));  // safe: type/reason/cause/ms only
    return { ok: false, reason, name, cause: causeCode };
  } finally {
    clearTimeout(timer);
  }
}

// The Video ID of the CURRENTLY-LIVE broadcast (for DVR — the player must load by Video ID, not the
// Live Input ID, to allow rewinding). Returns null if it can't be resolved (→ the player falls back to
// the Live Input ID, i.e. current behaviour, no DVR). Safe/secret-free logging only.
async function activeVideoUid(inputId) {
  inputId = inputId || CF_INPUT;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CF_TIMEOUT_MS);
  try {
    const url = "https://api.cloudflare.com/client/v4/accounts/" + CF_ACCOUNT + "/stream/live_inputs/" + inputId + "/videos";
    const r = await fetch(url, { headers: { Authorization: "Bearer " + CF_TOKEN }, signal: ctrl.signal });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.success || !Array.isArray(j.result)) return null;
    const vids = j.result;
    let v = vids.find((x) => x && x.uid && x.status && /live-?inprogress/i.test(x.status.state || ""));
    if (!v) {   // fallback: the most recent recording that isn't finished/errored yet
      v = vids.filter((x) => x && x.uid && x.status && !/ready|error/i.test(x.status.state || ""))
        .sort((a, b) => new Date(b.created || 0) - new Date(a.created || 0))[0];
    }
    return (v && /^[a-f0-9]{32}$/i.test(v.uid)) ? v.uid : null;
  } catch (e) {
    console.warn("[live] activeVideoUid failed " + JSON.stringify({ type: (e && e.name) || "Error" }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// compact, secret-free failure string for cf_status (surfaced in /api/live so it's diagnosable)
function cfErrStr(cf) {
  return "cf_error:" + (cf.reason || "unknown") + (cf.field ? (":" + cf.field) : "") + (cf.http ? (":http" + cf.http) : "") +
    (cf.code != null ? (":code" + cf.code) : "") + (cf.name ? (":" + cf.name) : "") + (cf.cause ? (":" + cf.cause) : "");
}

// Public playback URLs built from the LIVE INPUT uid (CF_PUBLIC_INPUT_ID) — this is the live
// stream, NOT a recording/VOD id (those are separate video objects with their own uids; we never
// fetch or use them here). All values are PUBLIC (no secret). Empty until configured.
// Strict formats — anything else (Hebrew text, a whole URL, the "customer-" prefix, the "copy the
// code" LABEL, stray chars) must NOT produce a player URL.
const RE_CF_CODE = /^[a-z0-9]+$/i;        // Cloudflare customer subdomain code: alphanumeric
const RE_CF_INPUT = /^[a-f0-9]{32}$/i;    // live input uid: 32-char hex

// "" when the playback config is valid; otherwise a clear, specific reason (surfaced in /api/live).
function playbackErr() {
  if (!CF_CODE && !CF_INPUT) return "not_configured";
  if (!RE_CF_CODE.test(CF_CODE)) return "bad_customer_code";
  if (!RE_CF_INPUT.test(CF_INPUT)) return "bad_input_id";
  return "";
}
function playback() {
  const err = playbackErr();
  if (err) {
    if (err !== "not_configured") console.warn("[live] invalid playback config " + JSON.stringify({ problem: err }));  // reason only, never the values
    return null;   // no broken URL — the UI shows the clean "player not configured" state
  }
  const base = "https://customer-" + CF_CODE + ".cloudflarestream.com/" + CF_INPUT;   // always an absolute HTTPS URL
  return { uid: CF_INPUT, customer: CF_CODE, iframe: base + "/iframe", hls: base + "/manifest/video.m3u8" };
}

// shape the row for public consumption (never leak internal/debug fields beyond what's useful)
function publicView(row) {
  if (!row) return { ok: false };
  var community = (row.visibility === "community");
  return {
    ok: true,
    is_live: !!row.is_live,
    mode: row.mode || "auto",
    visibility: community ? "community" : "public",   // drives the /live gate (signed-URL vault)
    title: row.title || "",
    description: row.description || "",
    scheduled_at: row.scheduled_at || null,
    started_at: row.started_at || null,
    platforms: Array.isArray(row.platforms) ? row.platforms : [],
    thumbnail_url: row.thumbnail_url || "",
    // COMMUNITY lives expose NO playable URL to the browser — the only way to watch is a signed URL
    // minted by /api/live-token after the entitlement check. Public lives keep the PUBLIC playback URL.
    live_video_uid: community ? null : (row.live_video_uid || null),   // the active broadcast's Video ID (DVR), public only
    playback: community ? null : playback(),
    playback_err: community ? "" : playbackErr(),
    ts: Date.now(),
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(204).end(); return; }

  // ---- PREVIEW TEST MODE (never Production) — read-only, Cloudflare-API only, no Supabase ----
  if (TEST_MODE) {
    if (req.method === "POST") { res.status(403).json({ error: "disabled_in_preview" }); return; }   // all writes refused
    const cf = await cfLiveStatus();
    const unknown = !cf.ok || !!cf.unknown;   // couldn't reach/parse CF, or an unrecognized state → UNKNOWN (never a false OFFLINE)
    res.status(200).json({
      ok: true, preview: true, unknown,
      is_live: (cf.ok && !cf.unknown) ? !!cf.live : false, mode: "auto",
      title: "", description: "", scheduled_at: null, started_at: null, platforms: [],
      playback: playback(), playback_err: playbackErr(),
      cf_status: cf.ok ? (cf.unknown ? ("unknown:" + (cf.status || "")) : cf.status) : cfErrStr(cf),
      ts: Date.now(),
    });
    return;
  }

  if (!SVC) { res.status(500).json({ error: "missing_service_key" }); return; }

  // ---- admin writes -------------------------------------------------------
  if (req.method === "POST") {
    if (!(await verifyAdmin(req))) { res.status(403).json({ error: "forbidden" }); return; }
    let body = req.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    body = body || {};
    const patch = { updated_at: new Date().toISOString() };
    if (typeof body.title === "string") patch.title = body.title.slice(0, 200);
    if (typeof body.description === "string") patch.description = body.description.slice(0, 1000);
    if (["auto", "offline", "soon"].indexOf(body.mode) >= 0) patch.mode = body.mode;
    if (["public", "community"].indexOf(body.visibility) >= 0) patch.visibility = body.visibility;   // public ⇄ community (the vault toggle)
    if ("scheduled_at" in body) patch.scheduled_at = body.scheduled_at || null;   // ISO string or null
    if (Array.isArray(body.platforms)) {
      patch.platforms = body.platforms
        .filter(p => p && typeof p.url === "string")
        .slice(0, 8)
        .map(p => ({ name: String(p.name || "").slice(0, 40), url: String(p.url).slice(0, 300) }));
    }
    if (typeof body.thumbnail_url === "string") patch.thumbnail_url = body.thumbnail_url.slice(0, 500);   // live "soon" background
    const row = await patchRow(patch);
    res.status(200).json(publicView(row));
    return;
  }

  // ---- public read (+ throttled Cloudflare reconcile) ---------------------
  let row = await getRow();
  if (!row) { res.status(200).json({ ok: false, error: "no_row" }); return; }

  // Reconcile against Cloudflare at most once per RECONCILE_MS (cost-efficient, rate-limited).
  // When CF is configured this reconcile is the AUTHORITY on live/offline:
  //   • it catches a MISSED disconnect — CF reports not-connected → we flip is_live false (req #2);
  //   • a stream CF keeps confirming stays live for as long as it runs — the max-duration cap below
  //     is reached ONLY in a webhook-only deployment (no CF reconcile), so a stream that continues to
  //     be verified against Cloudflare is NEVER force-stopped (requirement #1).
  // COMMUNITY lives stream to the CLOSED input, so reconcile is_live against THAT input (not the public
  // one) when the row is in community mode. Everything else (is_live write path) is unchanged.
  const reconcileInput = (row.visibility === "community") ? CF_CLOSED : CF_INPUT;
  const cfConfigured = !!(CF_ACCOUNT && CF_TOKEN && reconcileInput);
  // detect a NEW broadcast fast (short throttle while offline); verify an ongoing one cheaply (90s while live).
  const throttleMs = row.is_live ? RECONCILE_MS : OFFLINE_RECONCILE_MS;
  const stale = !row.verified_at || (Date.now() - new Date(row.verified_at).getTime() > throttleMs);
  if (stale) {
    if (cfConfigured) {
      const cf = await cfLiveStatus(reconcileInput);
      if (cf.ok && !cf.unknown) {
        const fields = { verified_at: new Date().toISOString(), cf_status: cf.status };
        if (cf.live !== !!row.is_live) {
          fields.is_live = cf.live;
          if (cf.live && !row.started_at) fields.started_at = new Date().toISOString();
          fields.updated_at = new Date().toISOString();
        }
        const updated = await patchRow(fields);
        if (updated) row = updated;
        // DVR Video ID — in a SEPARATE patch so a missing live_video_uid column (SQL not run yet) can never
        // break the is_live update above (patchRow returns null on error → the live still shows).
        if (cf.live) {
          const vid = await activeVideoUid(reconcileInput);
          if (vid && vid !== row.live_video_uid) { const u2 = await patchRow({ live_video_uid: vid }); if (u2) row = u2; }
        } else if (row.live_video_uid) {
          const u2 = await patchRow({ live_video_uid: null }); if (u2) row = u2;
        }
        // scheduled-live auto-simulcast: input live → wire the YouTube Output; offline → tear it down.
        // Best-effort; never blocks or breaks the is_live reconcile above.
        try {
          if (cf.live) await activateScheduledOutput(reconcileInput);
          else await cleanupScheduledOutputs(reconcileInput);
          await endFinishedLives(reconcileInput, cf.live);   // retire finished "live" rows (status-only, keeps recordings)
          if (!cf.live) {
            // auto-stop the YouTube broadcast once the feed has stayed offline past the grace window.
            // row is the just-patched status: on the cycle it flips offline, updated_at=now (offMs≈0, no
            // action yet); it grows across subsequent offline cycles, and a reconnect resets it.
            const offMs = (!row.is_live && row.updated_at) ? (Date.now() - new Date(row.updated_at).getTime()) : 0;
            await autoStopStaleYouTube(reconcileInput, offMs);
          }
        } catch (e) { /* best-effort */ }
      } else {
        // unrecognized state OR a CF error — don't change is_live (keep last known), record why & back off
        await patchRow({ verified_at: new Date().toISOString(), cf_status: cf.ok ? ("unknown:" + (cf.status || "")) : cfErrStr(cf) });
      }
    } else if (row.is_live && row.started_at &&
               (Date.now() - new Date(row.started_at).getTime() > MAX_LIVE_MS)) {
      // Webhook-only deployment (no CF reconcile): a missed disconnect must not leave LIVE on
      // indefinitely. This branch never runs once CF is configured, so it can't kill a verified stream.
      const capped = await patchRow({ is_live: false, cf_status: "max_duration_guard", updated_at: new Date().toISOString() });
      if (capped) row = capped;
    }
  }

  res.status(200).json(publicView(row));
}
