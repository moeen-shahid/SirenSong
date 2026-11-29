#!/usr/bin/env node
// SirenSong live server. No dependencies. Needs Node.js 18 or newer.
//   node server.js            then open http://localhost:8080
//   PORT=3000 node server.js  to use another port
//   node server.js --debug    to print the first record of each upstream reply
//
// It serves the page and one endpoint, /api/ships?region=<key>, which fetches live AIS
// positions from Fintraffic's open Digitraffic service and trims them to the chart.
// It also proxies Orcasound's live hydrophones (/api/hydro, /hydro/<node>/...) and runs "Listen together" (/api/together/...):
// shared listening rooms with presence, whale flags, a logbook in data/logbook.json and shared detector labels.
//   DATA_DIR=/some/folder node server.js  keeps the logbook and shared labels somewhere other than ./data
// Ship data: Source Fintraffic / Digitraffic, licence CC 4.0 BY.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 8080;
const BASE = (process.env.AIS_BASE || 'https://meri.digitraffic.fi/api/ais/v1').replace(/\/$/, '');
const DEBUG = process.argv.includes('--debug');
// Live underwater audio: Orcasound's public hydrophone streams in the Salish Sea (open data on AWS)
const HYDRO = (process.env.HYDRO_BASE || 'https://s3-us-west-2.amazonaws.com/streaming-orcasound-net').replace(/\/$/, '');
const HYDRO_NODES = { rpi_orcasound_lab: 'Orcasound Lab, Haro Strait', rpi_port_townsend: 'Port Townsend', rpi_bush_point: 'Bush Point, Whidbey Island', rpi_sunset_bay: 'Sunset Bay', rpi_north_sjc: 'North San Juan Channel' };
const HEADERS = { 'Digitraffic-User': 'SirenSong/hackathon-demo', 'Accept-Encoding': 'gzip', 'Accept': 'application/json' };
const REGIONS = JSON.parse(fs.readFileSync(path.join(__dirname, 'regions.json'), 'utf8'));
const MAX_AGE_MS = 20 * 60 * 1000, CACHE_MS = 10 * 1000, META_EVERY_MS = 6 * 3600 * 1000;

if (typeof fetch !== 'function') { console.error('This needs Node.js 18 or newer (your version: ' + process.version + ').'); process.exit(1); }

async function getJson(url) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(url, { headers: HEADERS, signal: ctl.signal }).catch(e => { throw e.name !== 'AbortError' && e.cause ? new Error('could not reach ' + new URL(url).host + ' (' + (e.cause.code || e.cause.message) + ')') : e; });
    if (!r.ok) throw new Error('upstream answered HTTP ' + r.status + ' for ' + url.replace(BASE, ''));
    return await r.json();
  } finally { clearTimeout(to); }
}
const num = v => (typeof v === 'number' && isFinite(v) ? v : undefined);

// ---- vessel names and types (changes rarely, so fetched once and refreshed every few hours) ----
const meta = new Map(); let metaAt = 0, metaBusy = null, metaError = null;
function readMeta(v) {
  const m = v && (v.properties || v); if (!m) return;
  const mmsi = num(v.mmsi) ?? num(m.mmsi); if (!mmsi) return;
  const a = num(m.referencePointA) ?? num(m.refA) ?? 0, b = num(m.referencePointB) ?? num(m.refB) ?? 0;
  meta.set(mmsi, { name: String(m.name || '').trim(), type: num(m.shipType) ?? num(m.type) ?? 0, len: a + b });
}
function loadMeta() {
  if (metaBusy) return metaBusy;
  metaBusy = getJson(BASE + '/vessels').then(body => {
    const list = Array.isArray(body) ? body : body.features || body.vessels || [];
    if (DEBUG && list[0]) console.log('[debug] first vessel record:', JSON.stringify(list[0]));
    for (const v of list) readMeta(v);
    metaAt = Date.now(); metaError = null; console.log(`Vessel names loaded: ${meta.size}`);
  }).catch(e => { metaError = e.message; console.warn('Could not load vessel names (' + e.message + '). Ships will show by MMSI number.'); }).finally(() => { metaBusy = null; });
  return metaBusy;
}

// ---- positions ----
function readLocation(f) {
  const p = f && (f.properties || f); if (!p) return null;
  const c = f.geometry && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : [num(p.lon) ?? num(p.longitude), num(p.lat) ?? num(p.latitude)];
  const mmsi = num(f.mmsi) ?? num(p.mmsi), lon = num(c[0]), lat = num(c[1]); if (!mmsi || lon === undefined || lat === undefined) return null;
  let sog = num(p.sog) ?? 0; if (sog >= 102.2) sog = 0;               // 102.3 means "not available" in AIS
  let cog = num(p.cog); if (cog === undefined || cog >= 360) cog = num(p.heading); if (cog === undefined || cog >= 360) cog = 0; // 360 and 511 mean "not available"
  const ts = num(p.timestampExternal) ?? (num(p.time) !== undefined ? p.time * 1000 : undefined);
  return { mmsi, lon, lat, sog, cog, ts };
}
const cache = new Map();
async function shipsFor(key) {
  const R = REGIONS[key]; if (!R) { const e = new Error('unknown region "' + key + '"'); e.status = 400; throw e; }
  const hit = cache.get(key), now = Date.now();
  if (hit && now - hit.at < CACHE_MS) return hit.body;
  if (now - metaAt > META_EVERY_MS) { if (!meta.size) await loadMeta(); else loadMeta(); }
  let body;
  try {
    // ask only for the chart's surroundings; if the service does not accept the filter, ask for everything
    body = await getJson(`${BASE}/locations?latitude=${R.clat}&longitude=${R.clon}&radius=${R.radiusKm}&from=${now - MAX_AGE_MS}`);
  } catch (e) {
    if (DEBUG) console.log('[debug] filtered request failed (' + e.message + '), trying the unfiltered one');
    try { body = await getJson(BASE + '/locations'); }
    catch (e2) { if (hit) return { ...hit.body, stale: true }; throw e2; }
  }
  const list = Array.isArray(body) ? body : body.features || body.locations || [];
  if (DEBUG && list[0]) console.log('[debug] first location record:', JSON.stringify(list[0]));
  const ships = [];
  for (const f of list) {
    const s = readLocation(f); if (!s) continue;
    if (s.lon < R.lon0 || s.lon > R.lon1 || s.lat < R.lat0 || s.lat > R.lat1) continue;
    if (s.ts !== undefined && now - s.ts > MAX_AGE_MS) continue;
    const m = meta.get(s.mmsi);
    ships.push({ mmsi: s.mmsi, name: m ? m.name : '', type: m ? m.type : 0, len: m ? m.len : 0, lon: +s.lon.toFixed(5), lat: +s.lat.toFixed(5), sog: s.sog, cog: s.cog, ts: s.ts });
  }
  const out = { ok: true, region: key, fetchedAt: now, source: 'Fintraffic / Digitraffic, licence CC 4.0 BY', namesLoaded: meta.size, ships };
  cache.set(key, { at: now, body: out });
  console.log(`${new Date(now).toISOString().slice(11, 19)}  ${R.name}: ${ships.length} ships on the chart (${list.length} received)`);
  return out;
}

// ---- live hydrophone proxy ----
// The stream's address has changed over the years, so several known locations are tried and the one that answers is kept.
const HYDRO_BASES = process.env.HYDRO_BASE ? [HYDRO] : ['https://s3-us-west-2.amazonaws.com/audio-orcasound-net', 'https://audio-orcasound-net.s3.amazonaws.com', 'https://s3-us-west-2.amazonaws.com/streaming-orcasound-net', 'https://streaming-orcasound-net.s3.amazonaws.com'];
const hydroLatest = new Map(), HYDRO_STALE_MS = 3 * 60 * 1000;
const offline = msg => { const e = new Error(msg + '; this station may be offline, try another one'); e.status = 503; return e; };
async function hydroGet(url) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 15000);
  try { const r = await fetch(url, { signal: ctl.signal }); if (DEBUG) console.log('[debug] hydrophone', r.status, url); return r; } finally { clearTimeout(to); }
}
// Which folder is streaming now: read latest.txt, or failing that list the last few days of folders and take the newest
async function hydroFolder(node) {
  const hit = hydroLatest.get(node), now = Date.now(); if (hit && now - hit.at < 60000) return hit;
  let lastStatus = 0;
  for (const base of HYDRO_BASES) {
    try {
      let r = await hydroGet(`${base}/${node}/latest.txt`); lastStatus = r.status; let ts = r.ok ? (await r.text()).trim() : '';
      if (!/^[0-9]+$/.test(ts)) {
        const after = `${node}/hls/${Math.floor(now / 1000) - 4 * 86400}`;
        r = await hydroGet(`${base}?list-type=2&delimiter=/&prefix=${encodeURIComponent(node + '/hls/')}&start-after=${encodeURIComponent(after)}`); lastStatus = r.status || lastStatus;
        if (r.ok) { const found = [...(await r.text()).matchAll(/<Prefix>[^<]*\/hls\/([0-9]+)\/<\/Prefix>/g)].map(m => m[1]).sort(); ts = found.length ? found[found.length - 1] : ''; }
      }
      if (/^[0-9]+$/.test(ts)) { const out = { at: now, ts, base }; hydroLatest.set(node, out); console.log(`Hydrophone ${node}: streaming folder ${ts} at ${base}`); return out; }
    } catch (e) { if (DEBUG) console.log('[debug] hydrophone error at', base, e.message); }
  }
  throw new Error(lastStatus ? `the hydrophone stream could not be found (last answer HTTP ${lastStatus}); this station may be offline` : 'the hydrophone stream could not be reached');
}
async function hydroFile(node, file) {
  if (!HYDRO_NODES[node] || !/^(live\.m3u8|live[0-9]+\.ts)$/.test(file)) { const e = new Error('unknown hydrophone file'); e.status = 404; throw e; }
  const f = await hydroFolder(node), r = await hydroGet(`${f.base}/${node}/hls/${f.ts}/${file}`);
  if (!r.ok) { hydroLatest.delete(node); if (r.status === 404 && file === 'live.m3u8') throw offline(`${HYDRO_NODES[node]} is not streaming right now`); throw new Error(`hydrophone stream answered HTTP ${r.status} for ${file}`); }
  // A station that has stopped leaves its last playlist behind; never pass hours-old sound off as live
  const changed = Date.parse(r.headers.get('last-modified') || ''), served = Date.parse(r.headers.get('date') || '') || Date.now(); // S3's own clock, so a wrong local clock cannot matter
  if (file === 'live.m3u8' && changed && served - changed > HYDRO_STALE_MS) { hydroLatest.delete(node); throw offline(`${HYDRO_NODES[node]} has sent no sound since ${new Date(changed).toISOString().slice(11, 16)} UTC`); }
  return { type: file.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl', body: Buffer.from(await r.arrayBuffer()) };
}

// ---- Listen together: shared live listening rooms, one per hydrophone station ----
// Anonymous listeners (server-checked names, no free text), presence over Server-Sent Events, "I hear a whale" flags that become
// a confirmed detection when 2 or more different listeners flag the same station within 20 s, a logbook kept in data/logbook.json,
// and detector labels shared between everyone's browsers (data/shared-labels.json).
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data'), LOGBOOK_FILE = path.join(DATA, 'logbook.json'), LABELS_FILE = path.join(DATA, 'shared-labels.json');
const ANIMALS = ['Puffin', 'Otter', 'Seal', 'Heron', 'Gull', 'Tern', 'Cormorant', 'Pelican', 'Octopus', 'Starfish', 'Urchin', 'Crab', 'Salmon', 'Herring', 'Sea Lion', 'Kelp', 'Sandpiper', 'Plover', 'Albatross', 'Petrel', 'Murre', 'Guillemot', 'Eider', 'Loon', 'Grebe', 'Anemone', 'Limpet', 'Nautilus', 'Seahorse', 'Jellyfish'];
const CLASSES = ['right', 'orca', 'humpback', 'ship', 'ambient'], SPECIES = ['', 'orca', 'humpback', 'right'], NFEAT = 432;
const T = { window: 20000, flagGap: 4000, flagsPerMin: 6, labelsPerMin: 30, labelsPerListener: 150, labelsMax: 2000, logMax: 500, beatTimeout: 45000, perIp: 40, maxListeners: 300 };
const listeners = new Map();                 // sid -> { sid, token, name, station, res, ip, beat, flags: [times], labels: [times], nLabels, renames: [times] }
const pending = new Map();                   // station -> [{ sid, name, species, reading, at }]: flags waiting for a second listener
let logbook = [], sharedLabels = [], labelSeq = 0;
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') { console.warn(`Could not read ${path.relative(__dirname, file)} (${e.message}); starting afresh and keeping the old file as .bad`); try { fs.renameSync(file, file + '.bad'); } catch (e2) { /* fine */ } } return null; }
}
(function loadTogether() {
  const lb = readJson(LOGBOOK_FILE); if (lb && Array.isArray(lb.entries)) logbook = lb.entries.filter(e => e && typeof e.id === 'string' && Array.isArray(e.by)).slice(-T.logMax);
  const sl = readJson(LABELS_FILE); if (sl && Array.isArray(sl.labels)) sharedLabels = sl.labels.filter(l => l && CLASSES.includes(l.cls) && Array.isArray(l.feat) && l.feat.length === NFEAT).slice(-T.labelsMax);
  labelSeq = sharedLabels.reduce((m, l) => Math.max(m, +l.id || 0), 0);
  if (logbook.length || sharedLabels.length) console.log(`Listen together: ${logbook.length} logbook entries and ${sharedLabels.length} shared labels loaded from data/`);
})();
// Writes go to a temporary file first and are then renamed, so a crash never leaves half a logbook
const writes = new Map(), FILES = { [LOGBOOK_FILE]: () => ({ version: 1, entries: logbook }), [LABELS_FILE]: () => ({ version: 1, labels: sharedLabels }) };
function writeNow(file) { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(FILES[file]())); fs.renameSync(file + '.tmp', file); } catch (e) { console.warn('Could not save ' + path.relative(__dirname, file) + ': ' + e.message); } }
function saveLater(file) { if (!writes.has(file)) writes.set(file, setTimeout(() => { writes.delete(file); writeNow(file); }, 300)); }
function flushWrites() { for (const [file, to] of writes) { clearTimeout(to); writes.delete(file); writeNow(file); } }

const validName = s => { const m = /^([A-Za-z ]{2,20}) ([1-9][0-9]?)$/.exec(typeof s === 'string' ? s : ''); return !!m && ANIMALS.includes(m[1]); };
const nameTaken = (name, except) => [...listeners.values()].some(l => l.name === name && l.sid !== except);
function freshName(except) { for (let i = 0; i < 300; i++) { const n = ANIMALS[crypto.randomInt(ANIMALS.length)] + ' ' + (1 + crypto.randomInt(99)); if (!nameTaken(n, except)) return n; } return 'Puffin ' + (1 + crypto.randomInt(99)); }
const sse = (l, event, data) => { try { l.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { /* closed; the close handler drops it */ } };
const counts = () => { const c = {}; for (const id of Object.keys(HYDRO_NODES)) c[id] = 0; for (const l of listeners.values()) c[l.station]++; return c; };
const here = station => [...listeners.values()].filter(l => l.station === station).map(l => l.name).sort();
const labelStats = () => ({ n: sharedLabels.length, listeners: new Set(sharedLabels.map(l => l.by)).size });
const pendingOut = station => (pending.get(station) || []).filter(f => Date.now() - f.at < T.window).map(f => ({ name: f.name, species: f.species, ttl: T.window - (Date.now() - f.at) }));
function broadcastPresence() { const c = counts(); for (const l of listeners.values()) sse(l, 'presence', { station: l.station, counts: c, here: here(l.station) }); }
function dropListener(sid, why) {
  const l = listeners.get(sid); if (!l) return; listeners.delete(sid); try { l.res.end(); } catch (e) { /* fine */ }
  if (DEBUG) console.log(`[debug] listen together: ${l.name} left (${why})`); broadcastPresence();
}
// Heartbeat: the page posts /beat every 15 s; anyone silent for 45 s is dropped, even if their connection is still half open
setInterval(() => {
  const now = Date.now(); for (const l of [...listeners.values()]) if (now - l.beat > T.beatTimeout) dropListener(l.sid, 'no heartbeat');
  for (const l of listeners.values()) try { l.res.write(': ping\n\n'); } catch (e) { /* fine */ }
  for (const [st, fl] of pending) { const keep = fl.filter(f => now - f.at < T.window); if (keep.length) pending.set(st, keep); else pending.delete(st); }
}, 5000).unref();

function openStream(req, res, u) {
  const station = u.searchParams.get('station') || '', ip = req.socket.remoteAddress || '';
  if (!HYDRO_NODES[station]) { send(res, 400, 'application/json', JSON.stringify({ ok: false, error: 'unknown station' })); return; }
  if (listeners.size >= T.maxListeners || [...listeners.values()].filter(l => l.ip === ip).length >= T.perIp) { send(res, 429, 'application/json', JSON.stringify({ ok: false, error: 'too many listeners from here right now' })); return; }
  const want = u.searchParams.get('name'), sid = crypto.randomBytes(9).toString('hex');
  const l = { sid, token: crypto.randomBytes(18).toString('hex'), name: validName(want) && !nameTaken(want) ? want : freshName(), station, res, ip, beat: Date.now(), flags: [], labels: [], nLabels: 0, renames: [] };
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 4000\n\n'); listeners.set(sid, l); req.socket.setTimeout(0);
  req.on('close', () => dropListener(sid, 'closed'));
  sse(l, 'hello', { sid, token: l.token, name: l.name, station, logbook: logbook.slice(-50), labels: labelStats(), flags: pendingOut(station), window: T.window });
  broadcastPresence();
}
const fail = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
function readBody(req, max) {
  return new Promise((ok, no) => {
    if (+req.headers['content-length'] > max) { no(fail(413, 'request body too large')); return; }
    const parts = []; let n = 0, done = false;
    req.on('data', c => { if (done) return; n += c.length; if (n > max) { done = true; no(fail(413, 'request body too large')); return; } parts.push(c); });
    req.on('end', () => { if (done) return; done = true; try { const j = JSON.parse(Buffer.concat(parts).toString('utf8')); if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(); ok(j); } catch (e) { no(fail(400, 'the body must be a JSON object')); } });
    req.on('error', no);
  });
}
function auth(b) {
  const l = typeof b.sid === 'string' && listeners.get(b.sid), tok = Buffer.from(typeof b.token === 'string' ? b.token : '');
  if (!l || tok.length !== l.token.length || !crypto.timingSafeEqual(tok, Buffer.from(l.token))) throw fail(403, 'not in the room; join again');
  l.beat = Date.now(); return l;
}
const recent = (arr, ms) => { const now = Date.now(); while (arr.length && now - arr[0] > ms) arr.shift(); return arr.length; };
// What the flagger's detector was hearing: the top class and in how many of the last windows
function readReading(r) {
  if (r == null) return null; if (typeof r !== 'object' || Array.isArray(r)) throw fail(400, 'reading must be an object or null');
  if (!CLASSES.includes(r.cls) || !Number.isInteger(r.k) || !Number.isInteger(r.n) || r.n < 1 || r.n > 60 || r.k < 0 || r.k > r.n) throw fail(400, 'reading is not valid');
  return { cls: r.cls, k: r.k, n: r.n };
}
const majority = votes => { let best = '', bn = 0; for (const s of SPECIES) if (s && (votes[s] || 0) > bn) { best = s; bn = votes[s]; } return best; };
function flag(l, b) {
  const species = b.species == null ? '' : b.species; if (!SPECIES.includes(species)) throw fail(400, 'species must be orca, humpback, right or empty');
  const reading = readReading(b.reading), now = Date.now(), st = l.station;
  if (now - (l.flags[l.flags.length - 1] || 0) < T.flagGap) throw fail(429, 'one flag every few seconds, please');
  if (recent(l.flags, 60000) >= T.flagsPerMin) throw fail(429, 'too many flags in a minute; listen for a while first');
  l.flags.push(now);
  // A detection confirmed on this station in the last 20 s takes further flags as extra confirmations rather than starting a new one
  const last = logbook.slice(-20).reverse().find(e => e.station === st && now - e.lastAt < T.window);
  if (last) {
    if (!last.by.includes(l.name)) { last.by.push(l.name); if (species) last.votes[species] = (last.votes[species] || 0) + 1; last.species = majority(last.votes); if (reading) last.detector.push({ name: l.name, ...reading }); last.lastAt = now; saveLater(LOGBOOK_FILE); for (const x of listeners.values()) sse(x, 'confirmed', { entry: last, update: true }); }
    return { ok: true, joined: last.id };
  }
  const fl = (pending.get(st) || []).filter(f => now - f.at < T.window && f.sid !== l.sid);
  fl.push({ sid: l.sid, name: l.name, species, reading, at: now }); pending.set(st, fl);
  if (fl.length >= 2) {
    const votes = {}; for (const f of fl) if (f.species) votes[f.species] = (votes[f.species] || 0) + 1;
    const entry = { id: now.toString(36) + crypto.randomBytes(3).toString('hex'), at: new Date(fl[0].at).toISOString(), confirmedAt: new Date(now).toISOString(), lastAt: now, station: st, stationName: HYDRO_NODES[st], species: majority(votes), votes, by: fl.map(f => f.name), detector: fl.filter(f => f.reading).map(f => ({ name: f.name, ...f.reading })) };
    pending.delete(st); logbook.push(entry); if (logbook.length > T.logMax) logbook = logbook.slice(-T.logMax); saveLater(LOGBOOK_FILE);
    console.log(`Listen together: confirmed ${entry.species || 'a whale'} at ${entry.stationName}, heard by ${entry.by.join(', ')}`);
    for (const x of listeners.values()) sse(x, 'confirmed', { entry });
    return { ok: true, confirmed: entry.id };
  }
  for (const x of listeners.values()) if (x.station === st) sse(x, 'flag', { name: l.name, species, ttl: T.window });
  return { ok: true, waiting: true };
}
function addLabel(l, b) {
  if (!CLASSES.includes(b.cls)) throw fail(400, 'cls must be one of ' + CLASSES.join(', '));
  if (!Array.isArray(b.feat) || b.feat.length !== NFEAT || !b.feat.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1000)) throw fail(400, `feat must be ${NFEAT} finite numbers`);
  if (recent(l.labels, 60000) >= T.labelsPerMin) throw fail(429, 'too many labels in a minute');
  if (l.nLabels >= T.labelsPerListener) throw fail(429, 'thank you; that is the most labels one listener can share in a visit');
  l.labels.push(Date.now()); l.nLabels++;
  const lab = { id: ++labelSeq, cls: b.cls, by: l.name, at: Date.now(), feat: b.feat.map(v => Math.round(v * 1e4) / 1e4) };
  sharedLabels.push(lab); if (sharedLabels.length > T.labelsMax) sharedLabels = sharedLabels.slice(-T.labelsMax); saveLater(LABELS_FILE);
  const stats = labelStats(); for (const x of listeners.values()) sse(x, 'labels', { ...stats, last: lab.id });
  return { ok: true, id: lab.id, ...stats };
}
const ipHits = new Map();
setInterval(() => ipHits.clear(), 60000).unref();
async function together(req, res, u) {
  const ip = req.socket.remoteAddress || '', hits = (ipHits.get(ip) || 0) + 1, route = u.pathname.slice('/api/together/'.length);
  const out = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
  ipHits.set(ip, hits); if (hits > 1500) { out(429, { ok: false, error: 'too many requests; slow down' }); return; }
  try {
    if (route === 'live' && req.method === 'GET') { openStream(req, res, u); return; }
    if (route === 'state' && req.method === 'GET') { const st = HYDRO_NODES[u.searchParams.get('station')] ? u.searchParams.get('station') : null; out(200, { ok: true, counts: counts(), here: st ? here(st) : [], flags: st ? pendingOut(st) : [], logbook: logbook.slice(-50), labels: labelStats(), window: T.window }); return; }
    if (route === 'labels' && req.method === 'GET') {
      const since = Math.max(0, parseInt(u.searchParams.get('since'), 10) || 0), list = sharedLabels.filter(x => x.id > since).slice(0, 300);
      out(200, { ok: true, labels: list.map(x => ({ id: x.id, cls: x.cls, by: x.by, feat: x.feat })), more: list.length === 300, ...labelStats() }); return;
    }
    if (!['beat', 'leave', 'rename', 'move', 'flag', 'label'].includes(route)) { out(404, { ok: false, error: 'unknown endpoint' }); return; }
    if (req.method !== 'POST') { out(405, { ok: false, error: 'use POST' }); return; }
    const b = await readBody(req, route === 'label' ? 24000 : 2000), l = auth(b);
    if (route === 'beat') { out(200, { ok: true }); return; }
    if (route === 'leave') { dropListener(l.sid, 'left'); out(200, { ok: true }); return; }
    if (route === 'rename') { if (recent(l.renames, 60000) >= 10) throw fail(429, 'that is enough new names for a minute'); l.renames.push(Date.now()); l.name = freshName(l.sid); broadcastPresence(); out(200, { ok: true, name: l.name }); return; }
    if (route === 'move') { if (!HYDRO_NODES[b.station]) throw fail(400, 'unknown station'); l.station = b.station; broadcastPresence(); out(200, { ok: true, station: l.station, flags: pendingOut(l.station) }); return; }
    if (route === 'flag') { out(200, flag(l, b)); return; }
    if (route === 'label') { out(200, addLabel(l, b)); return; }
  } catch (e) {
    if (e.status === 413) { res.writeHead(413, { 'Content-Type': 'application/json', 'Connection': 'close' }); res.end(JSON.stringify({ ok: false, error: e.message }), () => req.destroy()); return; }
    if (!e.status) console.warn('Listen together error: ' + e.message);
    out(e.status || 500, { ok: false, error: e.status ? e.message : 'server error' });
  }
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushWrites(); process.exit(0); });

// ---- http ----
const PAGE = path.join(__dirname, 'public', 'index.html');
function send(res, status, type, body) { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); }
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/' || u.pathname === '/index.html') { fs.readFile(PAGE, (err, buf) => err ? send(res, 500, 'text/plain', 'public/index.html is missing') : send(res, 200, 'text/html; charset=utf-8', buf)); return; }
  if (u.pathname.startsWith('/api/together/')) { together(req, res, u); return; }
  if (u.pathname === '/api/ships') {
    try { send(res, 200, 'application/json', JSON.stringify(await shipsFor(u.searchParams.get('region') || 'gof'))); }
    catch (e) { console.warn('Ship feed error: ' + e.message); send(res, e.status || 502, 'application/json', JSON.stringify({ ok: false, error: e.name === 'AbortError' ? 'the ship feed did not answer in time' : e.message })); }
    return;
  }
  if (u.pathname === '/api/hydro') { send(res, 200, 'application/json', JSON.stringify({ ok: true, source: 'Orcasound', nodes: Object.entries(HYDRO_NODES).map(([id, name]) => ({ id, name })) })); return; }
  if (u.pathname.startsWith('/hydro/')) {
    const parts = u.pathname.split('/');
    try { const f = await hydroFile(parts[2], parts[3] || ''); send(res, 200, f.type, f.body); }
    catch (e) { if (DEBUG) console.log('[debug] hydrophone error:', e.message); send(res, e.status || 502, 'application/json', JSON.stringify({ ok: false, error: e.name === 'AbortError' ? 'the hydrophone stream did not answer in time' : e.message })); }
    return;
  }
  if (u.pathname === '/api/health') { send(res, 200, 'application/json', JSON.stringify({ ok: true, upstream: BASE, namesLoaded: meta.size, metaError, regions: Object.keys(REGIONS) })); return; }
  if (u.pathname.startsWith('/recordings/')) {
    const name = path.basename(u.pathname), type = name.endsWith('.json') ? 'application/json' : name.endsWith('.mp3') ? 'audio/mpeg' : name.endsWith('.wav') ? 'audio/wav' : 'application/octet-stream';
    fs.readFile(path.join(__dirname, 'public', 'recordings', name), (err, buf) => err ? send(res, 404, 'text/plain', 'Not found') : send(res, 200, type, buf)); return;
  }
  if (u.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  send(res, 404, 'text/plain', 'Not found');
}).listen(PORT, () => {
  console.log(`SirenSong is running. Open http://localhost:${PORT}`);
  console.log(`Ship feed: ${BASE}  (Source: Fintraffic / Digitraffic, licence CC 4.0 BY)`);
  loadMeta();
});
