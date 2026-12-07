<<<<<<< HEAD
// VRFS Tracker - backend (v0.8: faster, with loading progress). Refreshes VRFS data in the background so every visitor gets instant, current stats.
const express = require("express");
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const REGION = process.env.REGION || "EU"; // EU, US or AU
const REFRESH_MS = 60 * 1000;               // how often the server re-reads VRFS
const WINDOW_DAYS = 61;                     // how far back to track (about 2 months)
const STORE_FILE = path.join(__dirname, "daily-ids.json"); // remembers every Daily 2v2 ever seen

const app = express();

// Serve the page with the loading bar script added (so index.html needs no edits)
app.get(["/", "/index.html"], (req, res) => {
  fs.readFile(path.join(__dirname, "public", "index.html"), "utf8", (err, html) => {
    if (err) return res.status(500).send("public/index.html is missing");
    res.set("Cache-Control", "no-cache");
    res.type("html").send(html.includes("loadbar.js") ? html : html.replace("</head>", '<script src="/loadbar.js"></script></head>'));
  });
});
app.use(express.static(path.join(__dirname, "public")));

const STANDINGS = (id, group = 1) =>
  `https://api.vrfs.gg/webhooks/v1/tournaments_standings_pub_table_2.php?tournament_id=${id}&group_id=${group}`;
const LIST = (state) =>
  `https://vrfs.gg/tournaments/?state=${state}&sort_by=when_starts&region=${REGION}`;

// ---------- Saved memory of Daily 2v2 ids (so history grows past VRFS's 500 limit) ----------
function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE_FILE, "utf8")); } catch { return {}; }
}
function saveStore(store) {
  try {
    // keep only the newest 200 ids so the file never grows forever
    const keep = Object.values(store).sort((a, b) => b.id - a.id).slice(0, 200);
    fs.writeFileSync(STORE_FILE, JSON.stringify(Object.fromEntries(keep.map((t) => [t.id, t]))));
  } catch (e) { console.error("could not save", STORE_FILE, e.message); }
}
const store = loadStore();

// Cache so we never hammer vrfs.gg, however many visitors there are
const cache = new Map();
async function get(url, ttl = 20000) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.body;
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; vrfs-tracker/0.8)" } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  const body = await r.text();
  cache.set(url, { t: Date.now(), body });
  return body;
}
// Throw away old raw pages so memory stays small
setInterval(() => {
  for (const [k, v] of cache) if (Date.now() - v.t > 15 * 60 * 1000) cache.delete(k);
}, 5 * 60 * 1000);

// Standings table: # | Team [id: N] | P W D L GF GA GD Pts | Form
function parseStandings(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $("tr").each((_, tr) => {
    const td = $(tr).find("td");
    if (td.length < 10) return;
    const t = (i) => $(td[i]).text().replace(/\s+/g, " ").trim();
    const m = t(1).match(/^(.*?)\s*\[id:\s*(\d+)\]\s*$/);
    const img = $(tr).find("img").first().attr("src");
    rows.push({
      pos: parseInt(t(0), 10),
      logo: img ? new URL(img, "https://vrfs.gg/").href : null,
      team: m ? m[1] : t(1),
      clubId: m ? m[2] : null,
      P: +t(2), W: +t(3), D: +t(4), L: +t(5),
      GF: +t(6), GA: +t(7), GD: +t(8), Pts: +t(9),
      form: t(10).replace(/\s+/g, "")
    });
  });
  return rows;
}

// Find a start date in a list row (data attributes holding epoch or ISO times)
function findDate($, el) {
  const vals = [];
  $(el).add($(el).find("*")).each((_, n) => {
    for (const [k, v] of Object.entries(n.attribs || {})) {
      if (/time|date|start/i.test(k)) vals.push(String(v));
    }
  });
  for (const v of vals) {
    if (/^\d{10,13}$/.test(v)) { const n = +v; return new Date(n < 1e12 ? n * 1000 : n); }
    if (/\d{4}-\d{2}-\d{2}/.test(v)) { const d = new Date(v); if (!isNaN(d)) return d; }
  }
  return null;
}

// All Daily 2v2 tournaments on a list page -> [{ id, state, date }]
async function dailyList(state) {
  const html = await get(LIST(state));
  const $ = cheerio.load(html);
  const found = new Map();
  const add = (id, date) => {
    if (!id) return;
    const old = found.get(id);
    found.set(id, { id, state, date: (old && old.date) || date || null });
  };
  $("tr").each((_, tr) => {
    const m = $(tr).text().replace(/\s+/g, " ").match(/Daily 2v2\s*#(\d+)/i);
    if (m) add(m[1], findDate($, tr));
  });
  $("a[href*='tournament_id=']").each((_, a) => {
    if (/daily\s*2v2/i.test($(a).text())) {
      add(($(a).attr("href") || "").match(/tournament_id=(\d+)/)?.[1], findDate($, a));
    }
  });
  for (const m of html.matchAll(/Daily 2v2[\s\S]{0,80}?#(\d{4,})/gi)) add(m[1], null);
  return [...found.values()];
}

// The finished list barely changes, so only re-read it every 5 minutes
let finishedListCache = { t: 0, list: [] };
const safeList = async (state, info) => {
  try {
    if (state === "finished" && finishedListCache.list.length && Date.now() - finishedListCache.t < 5 * 60 * 1000) {
      return finishedListCache.list;
    }
    const list = await dailyList(state);
    if (state === "finished" && list.length) finishedListCache = { t: Date.now(), list };
    return list;
  } catch (e) { info[state + "Error"] = e.message; return []; }
};

async function pool(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

// ---------- Background snapshot: every Daily 2v2 from the last 2 months ----------
let snapshot = null;
let building = false;
let progress = { done: 0, total: 0, stage: "starting" }; // shown as the loading bar while the server warms up
const finishedTables = new Map();                        // finished Dailys never change, so keep their tables for good

async function buildSnapshot() {
  if (building) return;
  building = true;
  try {
    const info = {};
    progress = { done: 0, total: 0, stage: "Finding Dailys" };
    const [ongoing, upcoming, finished] = await Promise.all([
      safeList("ongoing", info), safeList("upcoming", info), safeList("finished", info)
    ]);

    // Remember everything we see, then merge with what we remembered before
    const live = [...finished, ...upcoming, ...ongoing];
    for (const t of live) {
      store[t.id] = { id: t.id, date: t.date ? t.date.toISOString() : store[t.id]?.date || null };
    }
    if (live.length) saveStore(store);

    const all = new Map();
    for (const s of Object.values(store)) {
      all.set(s.id, { id: s.id, state: "finished", date: s.date ? new Date(s.date) : null });
    }
    for (const t of live) all.set(t.id, { ...t, date: t.date || all.get(t.id)?.date || null });

    const list = [...all.values()].sort((a, b) => b.id - a.id);
    info.counts = { ongoing: ongoing.length, upcoming: upcoming.length, finished: finished.length, remembered: Object.keys(store).length };

    // Last 2 months: drop anything with a known date older than the window,
    // keep undated ones, and never more than about one a day
    const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const window = list.filter((t) => !t.date || t.date >= since).slice(0, WINDOW_DAYS + 1);
    info.windowFilter = `last ${WINDOW_DAYS} days (${window.length} Daily 2v2s)`;

    // Current = newest ongoing, else soonest upcoming, else newest finished
    const ids = (arr) => arr.map((t) => +t.id);
    const current = ongoing.length ? String(Math.max(...ids(ongoing)))
      : upcoming.length ? String(Math.min(...ids(upcoming)))
      : finished.length ? String(Math.max(...ids(finished)))
      : null;
    if (current && !window.some((t) => t.id === current)) {
      window.unshift(all.get(current) || { id: current, state: "?", date: null });
    }

    // A Daily is "settled" (final, safe to keep forever) once it is finished and older than the current one
    const settled = (t) => t.state === "finished" && +t.id < +current;
    const olderList = list.filter((x) => !window.some((m) => m.id === x.id)).slice(0, 10);
    progress = { done: 0, total: window.length + olderList.length, stage: "Loading standings" };

    const fetchTable = async (t) => {
      try {
        if (settled(t) && finishedTables.has(t.id)) return { ...t, table: finishedTables.get(t.id) };
        const ttl = t.state === "finished" ? 60 * 1000 : 20000;
        const table = parseStandings(await get(STANDINGS(t.id), ttl));
        if (settled(t) && table.length) finishedTables.set(t.id, table);
        return { ...t, table };
      } catch (e) { return { ...t, table: [], error: e.message }; }
      finally { progress.done++; }
    };
    const results = await pool(window, 10, fetchTable);

    // A few older ones, only used to find a club's name/logo if it isn't in the last 2 months
    const older = await pool(olderList, 5, fetchTable);

    snapshot = { updatedAt: Date.now(), current, results, older, info };
    progress = { ...progress, stage: "ready" };
    console.log(`[${new Date().toISOString()}] snapshot: ${results.length} tournaments (last 2 months) + ${older.length} older, current #${current}`);
  } catch (e) {
    console.error("snapshot failed:", e.message);
  } finally {
    building = false;
  }
}

buildSnapshot();
setInterval(buildSnapshot, REFRESH_MS);

// ---------- API ----------
function rowsFor(clubId) {
  return snapshot.results.map((r) => {
    const me = r.table.find((x) => x.clubId === clubId);
    return me ? { id: r.id, state: r.state, date: r.date, teams: r.table.length, me, first: r.table[0] } : null;
  }).filter(Boolean).sort((a, b) => b.id - a.id);
}

app.get("/api/team/:clubId", (req, res) => {
  if (!snapshot) return res.status(503).json({ error: "Warming up - try again in a few seconds.", warming: true });
  const clubId = req.params.clubId.trim();
  const history = rowsFor(clubId);
  const cur = snapshot.results.find((r) => r.id === snapshot.current);
  const table = cur ? cur.table : [];
  const idx = table.findIndex((x) => x.clubId === clubId);
  const sum = (k) => history.reduce((s, h) => s + h.me[k], 0);
  const totals = {
    tournaments: history.length, P: sum("P"), W: sum("W"), D: sum("D"), L: sum("L"),
    GF: sum("GF"), GA: sum("GA"), GD: sum("GD"), Pts: sum("Pts"),
    wins1st: history.filter((h) => h.me.pos === 1 && h.state === "finished").length,
    top10: history.filter((h) => h.me.pos <= 10).length,
    best: history.length ? Math.min(...history.map((h) => h.me.pos)) : null
  };
  const olderRow = snapshot.older.map((o) => o.table.find((x) => x.clubId === clubId)).find(Boolean);
  res.json({
    clubId,
    clubName: history[0]?.me.team || olderRow?.team || null,
    clubLogo: history.find((h) => h.me.logo)?.me.logo || olderRow?.logo || null,
    current: {
      id: snapshot.current, total: table.length, me: idx >= 0 ? table[idx] : null, first: table[0] || null,
      nearby: idx >= 0 ? table.slice(Math.max(0, idx - 3), idx + 4) : [], top: table.slice(0, 5)
    },
    history, totals, updatedAt: snapshot.updatedAt
  });
});

app.get("/api/search", (req, res) => {
  if (!snapshot) return res.json([]);
  const q = (req.query.q || "").toLowerCase().trim();
  if (q.length < 2) return res.json([]);
  const seen = new Map();
  for (const r of [...snapshot.results, ...snapshot.older])
    for (const t of r.table)
      if (t.team.toLowerCase().includes(q) && !seen.has(t.clubId)) seen.set(t.clubId, { clubId: t.clubId, team: t.team });
  res.json([...seen.values()].slice(0, 8));
});

// Front page: live top 10 of the current Daily
app.get("/api/overview", (req, res) => {
  if (!snapshot) return res.status(503).json({ error: "Warming up - try again in a few seconds.", warming: true });
  const cur = snapshot.results.find((r) => r.id === snapshot.current);
  const table = cur ? cur.table : [];
  res.json({ id: snapshot.current, total: table.length, top: table.slice(0, 10), tracked: snapshot.results.length, updatedAt: snapshot.updatedAt });
});

// Loading bar: is the server ready, and how far through warming up is it?
app.get("/api/status", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ready: !!snapshot, progress, updatedAt: snapshot?.updatedAt || null });
});

// Used by the uptime pinger (keeps the free host awake)
app.get("/healthz", (req, res) => res.json({ ok: true, ready: !!snapshot, updatedAt: snapshot?.updatedAt || null }));

// Debug: shows what the window found
app.get("/api/debug/info", (req, res) => res.json(snapshot ? snapshot.info : { warming: true }));

// Debug: raw standings page for one tournament, e.g. /api/debug/standings/47648
app.get("/api/debug/standings/:id", async (req, res) => {
  try { res.type("text").send((await get(STANDINGS(req.params.id), 0)).slice(0, 4000)); }
  catch (e) { res.status(502).send(e.message); }
});

// Debug: /api/debug/ongoing  /api/debug/upcoming  /api/debug/finished
app.get("/api/debug/:state", async (req, res) => {
  try {
    const html = await get(LIST(req.params.state), 0);
    const list = await dailyList(req.params.state);
    res.type("text").send(
      `length: ${html.length}\nhas "Daily 2v2": ${html.includes("Daily 2v2")}\n` +
      `found ${list.length}: ${list.map((t) => `#${t.id}(${t.date ? t.date.toISOString() : "no date"})`).join(", ") || "none"}\n\n` +
      html.slice(0, 3000)
    );
  } catch (e) { res.status(502).send(e.message); }
});

=======
// VRFS Tracker - backend. Refreshes VRFS data in the background so every visitor gets instant, current stats.
const express = require("express");
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const REGION = process.env.REGION || "EU"; // EU, US or AU
const REFRESH_MS = 60 * 1000;               // how often the server re-reads VRFS
const WINDOW_DAYS = 61;                     // how far back to track (about 2 months)
const STORE_FILE = path.join(__dirname, "daily-ids.json"); // remembers every Daily 2v2 ever seen

const app = express();
app.use(express.static("public"));

const STANDINGS = (id, group = 1) =>
  `https://api.vrfs.gg/webhooks/v1/tournaments_standings_pub_table_2.php?tournament_id=${id}&group_id=${group}`;
const LIST = (state) =>
  `https://vrfs.gg/tournaments/?state=${state}&sort_by=when_starts&region=${REGION}`;

// ---------- Saved memory of Daily 2v2 ids (so history grows past VRFS's 500 limit) ----------
function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE_FILE, "utf8")); } catch { return {}; }
}
function saveStore(store) {
  try {
    // keep only the newest 200 ids so the file never grows forever
    const keep = Object.values(store).sort((a, b) => b.id - a.id).slice(0, 200);
    fs.writeFileSync(STORE_FILE, JSON.stringify(Object.fromEntries(keep.map((t) => [t.id, t]))));
  } catch (e) { console.error("could not save", STORE_FILE, e.message); }
}
const store = loadStore();

// Cache so we never hammer vrfs.gg, however many visitors there are
const cache = new Map();
async function get(url, ttl = 20000) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.body;
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; vrfs-tracker/0.7)" } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  const body = await r.text();
  cache.set(url, { t: Date.now(), body });
  return body;
}

// Standings table: # | Team [id: N] | P W D L GF GA GD Pts | Form
function parseStandings(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $("tr").each((_, tr) => {
    const td = $(tr).find("td");
    if (td.length < 10) return;
    const t = (i) => $(td[i]).text().replace(/\s+/g, " ").trim();
    const m = t(1).match(/^(.*?)\s*\[id:\s*(\d+)\]\s*$/);
    const img = $(tr).find("img").first().attr("src");
    rows.push({
      pos: parseInt(t(0), 10),
      logo: img ? new URL(img, "https://vrfs.gg/").href : null,
      team: m ? m[1] : t(1),
      clubId: m ? m[2] : null,
      P: +t(2), W: +t(3), D: +t(4), L: +t(5),
      GF: +t(6), GA: +t(7), GD: +t(8), Pts: +t(9),
      form: t(10).replace(/\s+/g, "")
    });
  });
  return rows;
}

// Find a start date in a list row (data attributes holding epoch or ISO times)
function findDate($, el) {
  const vals = [];
  $(el).add($(el).find("*")).each((_, n) => {
    for (const [k, v] of Object.entries(n.attribs || {})) {
      if (/time|date|start/i.test(k)) vals.push(String(v));
    }
  });
  for (const v of vals) {
    if (/^\d{10,13}$/.test(v)) { const n = +v; return new Date(n < 1e12 ? n * 1000 : n); }
    if (/\d{4}-\d{2}-\d{2}/.test(v)) { const d = new Date(v); if (!isNaN(d)) return d; }
  }
  return null;
}

// All Daily 2v2 tournaments on a list page -> [{ id, state, date }]
async function dailyList(state) {
  const html = await get(LIST(state));
  const $ = cheerio.load(html);
  const found = new Map();
  const add = (id, date) => {
    if (!id) return;
    const old = found.get(id);
    found.set(id, { id, state, date: (old && old.date) || date || null });
  };
  $("tr").each((_, tr) => {
    const m = $(tr).text().replace(/\s+/g, " ").match(/Daily 2v2\s*#(\d+)/i);
    if (m) add(m[1], findDate($, tr));
  });
  $("a[href*='tournament_id=']").each((_, a) => {
    if (/daily\s*2v2/i.test($(a).text())) {
      add(($(a).attr("href") || "").match(/tournament_id=(\d+)/)?.[1], findDate($, a));
    }
  });
  for (const m of html.matchAll(/Daily 2v2[\s\S]{0,80}?#(\d{4,})/gi)) add(m[1], null);
  return [...found.values()];
}

const safeList = async (state, info) => {
  try { return await dailyList(state); }
  catch (e) { info[state + "Error"] = e.message; return []; }
};

async function pool(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

// ---------- Background snapshot: every Daily 2v2 from the last 2 months ----------
let snapshot = null;
let building = false;

async function buildSnapshot() {
  if (building) return;
  building = true;
  try {
    const info = {};
    const [ongoing, upcoming, finished] = await Promise.all([
      safeList("ongoing", info), safeList("upcoming", info), safeList("finished", info)
    ]);

    // Remember everything we see, then merge with what we remembered before
    const live = [...finished, ...upcoming, ...ongoing];
    for (const t of live) {
      store[t.id] = { id: t.id, date: t.date ? t.date.toISOString() : store[t.id]?.date || null };
    }
    if (live.length) saveStore(store);

    const all = new Map();
    for (const s of Object.values(store)) {
      all.set(s.id, { id: s.id, state: "finished", date: s.date ? new Date(s.date) : null });
    }
    for (const t of live) all.set(t.id, { ...t, date: t.date || all.get(t.id)?.date || null });

    const list = [...all.values()].sort((a, b) => b.id - a.id);
    info.counts = { ongoing: ongoing.length, upcoming: upcoming.length, finished: finished.length, remembered: Object.keys(store).length };

    // Last 2 months: drop anything with a known date older than the window,
    // keep undated ones, and never more than about one a day
    const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const window = list.filter((t) => !t.date || t.date >= since).slice(0, WINDOW_DAYS + 1);
    info.windowFilter = `last ${WINDOW_DAYS} days (${window.length} Daily 2v2s)`;

    // Current = newest ongoing, else soonest upcoming, else newest finished
    const ids = (arr) => arr.map((t) => +t.id);
    const current = ongoing.length ? String(Math.max(...ids(ongoing)))
      : upcoming.length ? String(Math.min(...ids(upcoming)))
      : finished.length ? String(Math.max(...ids(finished)))
      : null;
    if (current && !window.some((t) => t.id === current)) {
      window.unshift(all.get(current) || { id: current, state: "?", date: null });
    }

    const fetchTable = async (t) => {
      try {
        const ttl = t.state === "finished" ? 10 * 60 * 1000 : 20000;
        return { ...t, table: parseStandings(await get(STANDINGS(t.id), ttl)) };
      } catch (e) { return { ...t, table: [], error: e.message }; }
    };
    const results = await pool(window, 6, fetchTable);

    // A few older ones, only used to find a club's name/logo if it isn't in the last 2 months
    const older = await pool(list.filter((x) => !window.some((m) => m.id === x.id)).slice(0, 10), 5, fetchTable);

    snapshot = { updatedAt: Date.now(), current, results, older, info };
    console.log(`[${new Date().toISOString()}] snapshot: ${results.length} tournaments (last 2 months) + ${older.length} older, current #${current}`);
  } catch (e) {
    console.error("snapshot failed:", e.message);
  } finally {
    building = false;
  }
}

buildSnapshot();
setInterval(buildSnapshot, REFRESH_MS);

// ---------- API ----------
function rowsFor(clubId) {
  return snapshot.results.map((r) => {
    const me = r.table.find((x) => x.clubId === clubId);
    return me ? { id: r.id, state: r.state, date: r.date, teams: r.table.length, me, first: r.table[0] } : null;
  }).filter(Boolean).sort((a, b) => b.id - a.id);
}

app.get("/api/team/:clubId", (req, res) => {
  if (!snapshot) return res.status(503).json({ error: "Warming up - try again in a few seconds." });
  const clubId = req.params.clubId.trim();
  const history = rowsFor(clubId);
  const cur = snapshot.results.find((r) => r.id === snapshot.current);
  const table = cur ? cur.table : [];
  const idx = table.findIndex((x) => x.clubId === clubId);
  const sum = (k) => history.reduce((s, h) => s + h.me[k], 0);
  const totals = {
    tournaments: history.length, P: sum("P"), W: sum("W"), D: sum("D"), L: sum("L"),
    GF: sum("GF"), GA: sum("GA"), GD: sum("GD"), Pts: sum("Pts"),
    wins1st: history.filter((h) => h.me.pos === 1 && h.state === "finished").length,
    top10: history.filter((h) => h.me.pos <= 10).length,
    best: history.length ? Math.min(...history.map((h) => h.me.pos)) : null
  };
  const olderRow = snapshot.older.map((o) => o.table.find((x) => x.clubId === clubId)).find(Boolean);
  res.json({
    clubId,
    clubName: history[0]?.me.team || olderRow?.team || null,
    clubLogo: history.find((h) => h.me.logo)?.me.logo || olderRow?.logo || null,
    current: {
      id: snapshot.current, total: table.length, me: idx >= 0 ? table[idx] : null, first: table[0] || null,
      nearby: idx >= 0 ? table.slice(Math.max(0, idx - 3), idx + 4) : [], top: table.slice(0, 5)
    },
    history, totals, updatedAt: snapshot.updatedAt
  });
});

app.get("/api/search", (req, res) => {
  if (!snapshot) return res.json([]);
  const q = (req.query.q || "").toLowerCase().trim();
  if (q.length < 2) return res.json([]);
  const seen = new Map();
  for (const r of [...snapshot.results, ...snapshot.older])
    for (const t of r.table)
      if (t.team.toLowerCase().includes(q) && !seen.has(t.clubId)) seen.set(t.clubId, { clubId: t.clubId, team: t.team });
  res.json([...seen.values()].slice(0, 8));
});

// Used by the uptime pinger (keeps the free host awake)
app.get("/healthz", (req, res) => res.json({ ok: true, ready: !!snapshot, updatedAt: snapshot?.updatedAt || null }));

// Debug: shows what the window found
app.get("/api/debug/info", (req, res) => res.json(snapshot ? snapshot.info : { warming: true }));

// Debug: raw standings page for one tournament, e.g. /api/debug/standings/47648
app.get("/api/debug/standings/:id", async (req, res) => {
  try { res.type("text").send((await get(STANDINGS(req.params.id), 0)).slice(0, 4000)); }
  catch (e) { res.status(502).send(e.message); }
});

// Debug: /api/debug/ongoing  /api/debug/upcoming  /api/debug/finished
app.get("/api/debug/:state", async (req, res) => {
  try {
    const html = await get(LIST(req.params.state), 0);
    const list = await dailyList(req.params.state);
    res.type("text").send(
      `length: ${html.length}\nhas "Daily 2v2": ${html.includes("Daily 2v2")}\n` +
      `found ${list.length}: ${list.map((t) => `#${t.id}(${t.date ? t.date.toISOString() : "no date"})`).join(", ") || "none"}\n\n` +
      html.slice(0, 3000)
    );
  } catch (e) { res.status(502).send(e.message); }
});

>>>>>>> 92b1c8bce60017a6faab5bf62d902bc12a932f27
app.listen(PORT, () => console.log(`VRFS Tracker on http://localhost:${PORT}`));