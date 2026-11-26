// PolyLean tracker. Runs automatically on GitHub (see .github/workflows/track.yml), not in anyone's browser.
// It looks at live markets, records every lean the model makes that ends within the window, and later marks
// each one Won or Lost when Polymarket settles the market. Result: results/ledger.json (public, every change is a git commit).
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

const PL = createRequire(import.meta.url)("./engine.js");

const DIRECT = {
  gamma: "https://gamma-api.polymarket.com",
  manifold: "https://api.manifold.markets",
  kalshi: "https://api.elections.kalshi.com",
  predictit: "https://www.predictit.org",
};

function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) (Array.isArray(v) ? v : [v]).forEach((x) => u.append(k, x));
  const s = u.toString();
  return s ? "?" + s : "";
}

export async function run(opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch;
  const now = opts.now || new Date();
  const file = opts.file || "results/ledger.json";
  const log = opts.log || console.log;
  const retryDelay = opts.retryDelay ?? 2000;
  const horizonDays = opts.horizonDays ?? 180;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getJson(kind, path, params, ms = 30000, tries = 3) {
    let last;
    for (let a = 1; a <= tries; a++) {
      try {
        const r = await fetchFn(DIRECT[kind] + path + qs(params), { signal: AbortSignal.timeout(ms), headers: { accept: "application/json" } });
        if (!r.ok) throw new Error("HTTP " + r.status);
        return await r.json();
      } catch (e) { last = e; if (a < tries) await sleep(retryDelay * a); }
    }
    throw new Error(kind + ": " + last.message);
  }

  // ---- load the existing record -------------------------------------------------
  let ledger = { entries: [] };
  if (existsSync(file)) {
    try { const j = JSON.parse(readFileSync(file, "utf8")); if (j && Array.isArray(j.entries)) ledger = j; }
    catch (e) { throw new Error("results file exists but could not be read: " + e.message); }   // never overwrite a record we cannot read
  }
  const before = ledger.entries.length;

  // ---- live data --------------------------------------------------------------------
  const pages = await Promise.all([0, 100].map((offset) =>
    getJson("gamma", "/markets", { active: "true", closed: "false", order: "volume24hr", ascending: "false", limit: 100, offset })));
  const markets = pages.flat().map(PL.normalizePm).filter(Boolean);
  if (!markets.length) throw new Error("Polymarket returned no usable markets");
  log("Polymarket markets:", markets.length);

  let kalshi = [];
  try {
    let cursor = "";
    for (let page = 0; page < 2; page++) {
      const p = { limit: 1000, status: "open", mve_filter: "exclude" };
      if (cursor) p.cursor = cursor;
      const data = await getJson("kalshi", "/trade-api/v2/markets", p);
      (data.markets || []).map(PL.normalizeKalshi).filter(Boolean).forEach((k) => kalshi.push(k));
      cursor = data.cursor;
      if (!cursor) break;
    }
  } catch (e) { log("Kalshi unavailable:", e.message); }
  kalshi.forEach((k) => { k.tok = PL.tokens(k.title); });
  log("Kalshi markets:", kalshi.length);

  let predictit = [];
  try {
    const data = await getJson("predictit", "/api/marketdata/all/", {});
    (data.markets || []).forEach((m) => PL.normalizePredictIt(m).forEach((c) => predictit.push(c)));
  } catch (e) { log("PredictIt unavailable:", e.message); }
  predictit.forEach((c) => { c.tok = PL.tokens(c.title); });
  log("PredictIt contracts:", predictit.length);

  const candidates = markets.filter((m) => !PL.preCheck(m, now)).sort((a, b) => b.volume24h - a.volume24h).slice(0, 60);
  const manifold = {};
  let fails = 0, next = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (next < candidates.length) {
      const m = candidates[next++];
      if (fails >= 5) { manifold[m.id] = []; continue; }
      try {
        const raw = await getJson("manifold", "/v0/search-markets", { term: PL.searchTerm(m.question), filter: "open", contractType: "BINARY", limit: 5 }, 12000, 2);
        manifold[m.id] = raw.map(PL.normalizeManifold).filter(Boolean); fails = 0;
      } catch (e) { fails++; manifold[m.id] = []; }
    }
  }));
  if (fails >= 5) log("Manifold failed repeatedly and was skipped for the rest of this run.");

  // ---- model ----------------------------------------------------------------------------
  const picks = markets.map((m) => {
    const srcs = PL.matchSources(m, kalshi, manifold[m.id] || [], predictit);
    const res = PL.score(m, srcs, now);
    return Object.assign({}, m, res, { sources: res.sources || srcs });
  });
  // Only markets that end within the window are recorded: money locked for years would never show a result.
  const inWindow = (r) => { const t = r.end ? new Date(r.end).getTime() : NaN; return !isNaN(t) && t - now.getTime() <= horizonDays * 864e5; };
  PL.updateLedger(ledger, picks.filter(inWindow), now.toISOString());
  const added = ledger.entries.length - before;

  // ---- settle finished markets -----------------------------------------------------------------
  const open = ledger.entries.filter((e) => e.outcome === null).map((e) => e.id);
  const wasOpen = open.length;
  for (let i = 0; i < open.length; i += 50) {
    const got = await getJson("gamma", "/markets", { id: open.slice(i, i + 50), closed: "any", limit: 100 });
    PL.applyResolutions(ledger, got);
  }
  const settled = wasOpen - ledger.entries.filter((e) => e.outcome === null).length;
  log("New leans recorded:", added, "| settled this run:", settled, "| total:", ledger.entries.length);

  // ---- save (one lean per line, so the git history reads clearly) -----------------------------------------
  const body = '{\n "version": 1,\n "updated": ' + JSON.stringify(now.toISOString()) + ',\n "horizon_days": ' + horizonDays +
    ',\n "entries": [\n' + ledger.entries.map((e) => "  " + JSON.stringify(e)).join(",\n") + "\n ]\n}\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  return { added, settled, total: ledger.entries.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((e) => { console.error("Tracker failed:", e.message); process.exit(1); });
}
