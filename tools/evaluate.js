#!/usr/bin/env node
// SirenSong detector evaluation.
//
//   node tools/evaluate.js                 full run (10 seeds)
//   node tools/evaluate.js --seeds 3       fewer seeds, faster
//   node tools/evaluate.js --json out.json also write every number to a JSON file
//
// Requirements: Node 18+ (tested on 22), no npm packages, and ffmpeg on the PATH (or at /usr/bin/ffmpeg)
// to decode the bundled MP3 recordings to 8 kHz mono float PCM.
//
// The detector is not re-implemented here. The script reads public/index.html, extracts the shipped
// <script> blocks (geography data, "SirenSong core" and "SirenSong engine"), and runs them in a fresh
// node:vm context, so every number below comes from the code the page ships.

'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(ROOT, 'public', 'index.html');
const REC_DIR = path.join(ROOT, 'public', 'recordings');

// ---------- arguments ----------
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
// 20261121 is the seed the app itself uses (Sim default). The others are arbitrary fixed seeds.
const ALL_SEEDS = [20261121, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const SEEDS = ALL_SEEDS.slice(0, Math.max(1, Math.min(ALL_SEEDS.length, +argOf('--seeds', ALL_SEEDS.length))));
const JSON_OUT = argOf('--json', null);
const N_TRAIN = 60, N_TEST = 40;      // what the app passes: sim.bootSteps(60, 40) in boot()
const CROWD_N = 30, CROWD_ROUNDS = 3; // the "volunteers" button calls sim.crowd(30) per click
const BIG_PER_CLASS = 200, BIG_SEED = 424242; // extra independent synthetic field set, for tighter estimates
const DITHER_OFFSETS = [0, 1, 2, 3, 4];       // realWindows seed sensitivity (offset added to the app's seed)

const t0 = process.hrtime.bigint();
const secs = () => Number(process.hrtime.bigint() - t0) / 1e9;

// ---------- load the shipped code ----------
const html = fs.readFileSync(HTML_PATH, 'utf8');
const sha = crypto.createHash('sha256').update(html).digest('hex').slice(0, 16);
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
function block(marker) {
  const b = blocks.filter(s => s.includes(marker));
  if (b.length !== 1) throw new Error(`expected exactly one <script> block containing "${marker}", found ${b.length}`);
  return b[0];
}
// The blocks are wrapped in one function so their declarations are local bindings. Builtins are bound
// locally too: global lookups through a vm context are very slow, and this keeps a run under two minutes
// without changing what the code computes.
const BUILTINS = 'Math,Float32Array,Uint8Array,Uint16Array,Uint8ClampedArray,Array,Object,String,Number,Date,Map,Set,JSON,Infinity,NaN,isFinite';
const src = `(function () { const {${BUILTINS}} = globalThis;\n`
  + ['const GEO =', '// ===== SirenSong core:', '// ===== SirenSong engine:'].map(block).join('\n;\n')
  + '\n;return { Sim, Net, RNG, CLASSES, NFEAT, accuracy, clipFrom, fieldSample, realWindows, CLIP, SR };\n})()';
const A = vm.runInContext(src, vm.createContext({}), { filename: 'public/index.html (extracted)' });
const { CLASSES } = A, K = CLASSES.length;

// ---------- small helpers ----------
const argmax = p => { let b = 0; for (let k = 1; k < p.length; k++) if (p[k] > p[b]) b = k; return b; };
const pct = v => (v * 100).toFixed(1) + '%';
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const sd = a => { const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) * (v - m), 0) / Math.max(1, a.length - 1)); };
const summary = a => ({ mean: mean(a), min: Math.min(...a), max: Math.max(...a), sd: sd(a), n: a.length });
const fmtS = s => `${pct(s.mean)} (range ${pct(s.min)} to ${pct(s.max)}, sd ${(s.sd * 100).toFixed(1)} pts, n=${s.n})`;
const pad = (s, n) => String(s).padStart(n), padE = (s, n) => String(s).padEnd(n);
const out = [];
const say = (s = '') => { out.push(s); console.log(s); };
const zeros = () => Array.from({ length: K }, () => new Array(K).fill(0));

function confusion(predict, X, Y) {
  const M = zeros(); for (let i = 0; i < X.length; i++) M[Y[i]][predict(X[i])]++; return M;
}
function accOf(M) { let c = 0, n = 0; for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) { n += M[i][j]; if (i === j) c += M[i][j]; } return c / n; }
function printConfusion(M, title) {
  say(title); say('  rows = true class, columns = predicted class');
  say('  ' + padE('', 10) + CLASSES.map(c => pad(c, 9)).join('') + pad('recall', 9));
  for (let i = 0; i < K; i++) { const n = M[i].reduce((s, v) => s + v, 0); say('  ' + padE(CLASSES[i], 10) + M[i].map(v => pad(v, 9)).join('') + pad(pct(M[i][i] / n), 9)); }
  const prec = CLASSES.map((_, j) => { let c = 0; for (let i = 0; i < K; i++) c += M[i][j]; return c ? M[j][j] / c : NaN; });
  say('  ' + padE('precision', 10) + prec.map(v => pad(isNaN(v) ? '-' : pct(v), 9)).join(''));
}
const netPredict = net => x => argmax(net.forward(x));

// ---------- baselines on the same features ----------
function majority(Y) { const c = new Array(K).fill(0); for (const y of Y) c[y]++; const m = argmax(c); return () => m; }
// Features standardised exactly as the net does (net.mu, net.sd from the training library).
function standardiser(net) { const { mu, sd: s } = net; return x => { const z = new Float64Array(x.length); for (let i = 0; i < x.length; i++) z[i] = (x[i] - mu[i]) / s[i]; return z; }; }
function nearestCentroid(X, Y, std) {
  const D = X[0].length, C = Array.from({ length: K }, () => new Float64Array(D)), n = new Array(K).fill(0);
  for (let i = 0; i < X.length; i++) { const z = std(X[i]); n[Y[i]]++; for (let d = 0; d < D; d++) C[Y[i]][d] += z[d]; }
  for (let k = 0; k < K; k++) for (let d = 0; d < D; d++) C[k][d] /= n[k];
  return x => { const z = std(x); let b = 0, bd = Infinity; for (let k = 0; k < K; k++) { let s = 0; for (let d = 0; d < D; d++) { const e = z[d] - C[k][d]; s += e * e; } if (s < bd) { bd = s; b = k; } } return b; };
}
function knn(X, Y, std, k) {
  const Z = X.map(std);
  return x => {
    const z = std(x), best = [];
    for (let i = 0; i < Z.length; i++) { let s = 0; for (let d = 0; d < z.length; d++) { const e = z[d] - Z[i][d]; s += e * e; } best.push([s, Y[i]]); }
    best.sort((a, b) => a[0] - b[0]); const v = new Array(K).fill(0); for (let i = 0; i < k; i++) v[best[i][1]]++; return argmax(v);
  };
}

// ---------- cloning a booted Sim (same trained weights and optimiser state, fresh RNG stream) ----------
function cloneSim(sim, seed) {
  const n = sim.net, net = new A.Net(n.nIn, n.nH, n.nOut, A.RNG(1));
  for (let p = 0; p < 4; p++) { net.P[p].set(n.P[p]); net.M[p].set(n.M[p]); net.V[p].set(n.V[p]); }
  net.mu.set(n.mu); net.sd.set(n.sd); net.t = n.t;
  return new A.Sim({ live: true, seed, net, X: sim.X.slice(), Y: sim.Y.slice(), TX: sim.TX, TY: sim.TY, accHist: sim.accHist.slice(), nLabels: sim.nLabels });
}
// Control for active learning: the same labelling rule as Sim.prototype.crowd (true class, replaced by a
// random class with probability 0.08), the same retrain(8), but clips are drawn at random instead of
// only the clips the detector is unsure about.
function randomLabels(sim, n) {
  for (let i = 0; i < n; i++) { const s = sim.fieldClip(); let cls = s.truth; if (sim.rng() > 0.92) cls = sim.rng.pick(CLASSES); sim.label(s, cls); }
  return { got: n, acc: sim.retrain(8) };
}

// ---------- real recordings ----------
function findFfmpeg() {
  for (const c of ['ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg']) {
    try { execFileSync(c, ['-version'], { stdio: 'ignore' }); return c; } catch (e) { /* try next */ }
  }
  return null;
}
// Decoded to 8 kHz mono float32. The browser does the same with OfflineAudioContext(1, 8000, 8000).decodeAudioData
// and reads channel 0 (all four files are mono). Resamplers and MP3 decoders differ slightly between ffmpeg and
// browsers, so sample counts, and therefore the app's realWindows seed, can differ by a few samples.
function decode(ffmpeg, file) {
  const buf = execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '1', '-ar', '8000', 'pipe:1'], { maxBuffer: 1 << 28 });
  const ab = new ArrayBuffer(buf.length); new Uint8Array(ab).set(buf); return new Float32Array(ab);
}
// Sound events in each recording, in seconds. Found by an in-band energy segmentation of the decoded audio
// (frames more than 6 to 8 dB above the file's 20th-percentile level) and checked by eye on spectrograms
// during this evaluation. They are approximate (about +/- 0.2 s) and were not made or checked by a
// marine bioacoustician. The orca file has calls or whistles almost everywhere and is not annotated.
const ANNOT = {
  'right-whale-upcalls.mp3': [[1.1, 2.3, 'upcall'], [4.9, 5.8, 'upcall'], [7.8, 9.0, 'upcall'], [11.3, 12.5, 'upcall']],
  'right-whale-mixed.mp3': [[1.6, 2.0, 'unclear'], [2.4, 6.9, 'tonal moans'], [7.1, 7.6, 'faint upsweep'], [8.6, 8.9, 'faint upsweep'], [11.1, 11.6, 'faint upsweep'],
    [12.4, 13.1, 'upcall'], [13.6, 14.2, 'upcall'], [15.0, 15.5, 'upcall'], [15.9, 16.3, 'unclear'], [16.8, 17.3, 'upcall'],
    [20.3, 20.8, 'gunshot'], [22.4, 22.7, 'gunshot'], [24.9, 25.4, 'gunshot']],
  'humpback-song.mp3': [[1.5, 3.7, 'song unit'], [6.5, 10.9, 'song unit'], [13.3, 15.4, 'song unit'], [17.5, 18.9, 'song unit'], [20.8, 28.7, 'song unit'],
    [31.1, 32.8, 'song unit'], [34.3, 36.0, 'song unit'], [36.6, 37.6, 'song unit'], [38.6, 40.5, 'song unit'], [43.7, 45.3, 'song unit'],
    [47.0, 49.1, 'song unit'], [49.3, 50.0, 'song unit'], [50.8, 53.5, 'song unit']],
  'orca-calls.mp3': null
};
// A window (1.5 s) is "call" if it overlaps one clear event by at least min(0.4 s, 80% of that event),
// "none" if it overlaps events by less than 0.1 s in total, otherwise "partial" (left out of both rates).
function windowStatus(events, t0) {
  if (!events) return { status: 'n/a', kind: null };
  const t1 = t0 + 1.5; let total = 0, best = null, bestOv = 0;
  for (const [a, b, kind] of events) {
    const ov = Math.max(0, Math.min(b, t1) - Math.max(a, t0)); total += ov;
    if (kind !== 'unclear' && ov >= Math.min(0.4, 0.8 * (b - a)) && ov > bestOv) { bestOv = ov; best = kind; }
  }
  if (best) return { status: 'call', kind: best };
  return { status: total < 0.1 ? 'none' : 'partial', kind: null };
}

// =====================================================================================================
say('SirenSong detector evaluation');
say(`index.html sha256 ${sha}..., node ${process.version}, seeds ${SEEDS.join(', ')}`);
say(`Procedure: Sim.prototype.bootSteps(${N_TRAIN}, ${N_TEST}) as in the app's boot(): ${5 * N_TRAIN} library clips for training, ${5 * N_TEST} field clips held out.`);
say('');

// Extra field set, independent of every training run, with the generating parameters kept for breakdowns.
const bigRng = A.RNG(BIG_SEED), BIG = [];
for (let c = 0; c < K; c++) for (let i = 0; i < BIG_PER_CLASS; i++) { const s = A.clipFrom(bigRng, A.fieldSample(bigRng, CLASSES[c])); BIG.push({ feat: s.feat, y: CLASSES.indexOf(s.truth), o: s.o }); }
const BX = BIG.map(b => b.feat), BY = BIG.map(b => b.y);

// Real recordings: windows do not depend on the network, so cut them once.
const ffmpeg = findFfmpeg();
const list = JSON.parse(fs.readFileSync(path.join(REC_DIR, 'list.json'), 'utf8'));
const recs = [];
if (!ffmpeg) say('WARNING: ffmpeg not found; skipping the real recordings. Install ffmpeg to run that part.\n');
else for (const it of list) {
  const file = path.join(REC_DIR, it.file), x = decode(ffmpeg, file), size = fs.statSync(file).size, appSeed = size + x.length;
  const dith = DITHER_OFFSETS.map(d => A.realWindows(x, appSeed + d));
  const status = dith[0].map(w => windowStatus(ANNOT[it.file], w.t0));
  recs.push({ it, file, n: x.length, dur: x.length / A.SR, appSeed, dith, status });
}

// ---------- per seed ----------
const R = [];
for (const seed of SEEDS) {
  const sim = new A.Sim({ live: true, seed });
  for (const _ of sim.bootSteps(N_TRAIN, N_TEST)) { /* run the generator to completion, as boot() does */ }
  const net = sim.net, pred = netPredict(net), std = standardiser(net);
  const r = { seed, appAcc: sim.accHist[0].acc };
  r.conf = confusion(pred, sim.TX, sim.TY);
  r.trainAcc = A.accuracy(net, sim.X, sim.Y);
  r.bigConf = confusion(pred, BX, BY);
  r.bigPred = BX.map(pred);
  const nc = nearestCentroid(sim.X, sim.Y, std), kn = knn(sim.X, sim.Y, std, 5), mj = majority(sim.Y);
  r.base = {
    majority: { test: accOf(confusion(mj, sim.TX, sim.TY)), big: accOf(confusion(mj, BX, BY)) },
    centroid: { test: accOf(confusion(nc, sim.TX, sim.TY)), big: accOf(confusion(nc, BX, BY)) },
    knn5: { test: accOf(confusion(kn, sim.TX, sim.TY)), big: accOf(confusion(kn, BX, BY)) }
  };
  // real recordings with this network (and the centroid baseline, app dither seed only)
  r.real = recs.map(rc => ({
    dith: rc.dith.map(ws => ws.map(w => argmax(net.forward(w.feat)))),
    probs: rc.dith[0].map(w => Array.from(net.forward(w.feat))),
    centroid: rc.dith[0].map(w => nc(w.feat))
  }));
  // active learning: three conditions from identical copies of the booted detector
  r.al = {};
  const conds = { crowd: s => s.crowd(CROWD_N), random: s => randomLabels(s, CROWD_N), none: s => ({ got: 0, acc: s.retrain(8) }) };
  for (const [name, fn] of Object.entries(conds)) {
    const s = cloneSim(sim, (seed * 7919 + 17) >>> 0), test = [r.appAcc], big = [accOf(r.bigConf)], got = [0];
    for (let k = 0; k < CROWD_ROUNDS; k++) { const q = fn(s); test.push(q.acc); big.push(accOf(confusion(netPredict(s.net), BX, BY))); got.push(got[got.length - 1] + q.got); }
    r.al[name] = { test, big, got };
  }
  R.push(r);
  process.stderr.write(`  seed ${seed} done (${secs().toFixed(1)} s)\n`);
}

// =====================================================================================================
say('1. SYNTHETIC HELD-OUT FIELD SET');
say('   Each seed builds its own library and its own held-out field set exactly as the app does, trains, and');
say('   scores itself on those 200 field clips (this is the "Field accuracy" the app prints at boot).');
say('');
say('   seed        field acc (200 clips)   extra field set (1000 clips)   training-library acc');
for (const r of R) say(`   ${padE(r.seed, 10)}  ${pad(pct(r.appAcc), 20)}   ${pad(pct(accOf(r.bigConf)), 27)}   ${pad(pct(r.trainAcc), 19)}`);
const S1 = summary(R.map(r => r.appAcc)), S1b = summary(R.map(r => accOf(r.bigConf))), S1t = summary(R.map(r => r.trainAcc));
say('');
say(`   Held-out field accuracy, app procedure:   ${fmtS(S1)}`);
say(`   Same networks on the extra 1000-clip set:  ${fmtS(S1b)}`);
say(`   Accuracy on their own training library:   ${fmtS(S1t)}`);
say('');
const pooled = zeros(); for (const r of R) for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) pooled[i][j] += r.conf[i][j];
printConfusion(R[0].conf, `   Confusion matrix, app seed ${R[0].seed} (200 held-out field clips):`);
say('');
printConfusion(pooled, `   Confusion matrix pooled over ${R.length} seeds (${R.length * 5 * N_TEST} clips):`);
say('');
// breakdown on the extra set: whale calls by SNR, and by whether ship noise was mixed in
say('   Whale-call recall on the extra set, by call SNR and by ship noise (all seeds pooled):');
const bins = [[-8, -4], [-4, 0], [0, 3], [3, 6]], brk = [];
for (const [lo, hi] of bins) for (const ship of [false, true]) {
  let c = 0, n = 0;
  for (const r of R) BIG.forEach((b, i) => { if (b.y > 2) return; const s = b.o.snr; if (s < lo || s >= hi) return; if ((b.o.shipDb != null) !== ship) return; n++; if (r.bigPred[i] === b.y) c++; });
  brk.push({ lo, hi, ship, n: n / R.length, recall: n ? c / n : NaN });
}
say('   SNR (dB)      no ship noise           with ship noise');
for (const [lo, hi] of bins) { const a = brk.find(b => b.lo === lo && !b.ship), b2 = brk.find(b => b.lo === lo && b.ship); say(`   ${padE(lo + ' to ' + hi, 12)}  ${pad(pct(a.recall), 7)} (${pad(a.n, 3)} clips)   ${pad(pct(b2.recall), 7)} (${pad(b2.n, 3)} clips)`); }
say('');

// -----------------------------------------------------------------------------------------------------
say('2. BASELINES ON THE SAME FEATURES AND THE SAME TRAINING LIBRARY');
say('   Majority class: always predict the most common training class (classes are balanced, so it is chance).');
say('   Nearest centroid and 5-nearest-neighbour: features standardised with the network\'s own mean and sd.');
say('');
say('   method               held-out field set (app)        extra 1000-clip set');
const B = {};
for (const [name, label] of [['majority', 'majority class'], ['centroid', 'nearest centroid'], ['knn5', '5-nearest neighbour']]) {
  B[name] = { test: summary(R.map(r => r.base[name].test)), big: summary(R.map(r => r.base[name].big)) };
  say(`   ${padE(label, 20)} ${padE(pct(B[name].test.mean) + ' (' + pct(B[name].test.min) + '-' + pct(B[name].test.max) + ')', 31)} ${pct(B[name].big.mean)} (${pct(B[name].big.min)}-${pct(B[name].big.max)})`);
}
say(`   ${padE('neural net (shipped)', 20)} ${padE(pct(S1.mean) + ' (' + pct(S1.min) + '-' + pct(S1.max) + ')', 31)} ${pct(S1b.mean)} (${pct(S1b.min)}-${pct(S1b.max)})`);
say('');

// -----------------------------------------------------------------------------------------------------
say('3. ACTIVE LEARNING (simulated crowd)');
say(`   "crowd": Sim.prototype.crowd(${CROWD_N}), as the volunteers button does it. It keeps only field clips the`);
say('   detector is under 70% sure about, labels them with the true class (replaced by a uniformly random class');
say('   8% of the time, so about 93.6% of labels are right), adds each twice, then retrain(8).');
say(`   Controls from identical copies of the same booted detector: "random" labels ${CROWD_N} random field clips with`);
say('   the same rule and the same retrain(8); "none" only runs retrain(8) with no new labels.');
say('   Each condition is applied 3 times in a row (30, 60, 90 labels). Mean over seeds; the app-style 200-clip');
say('   test set is noisy, so the extra 1000-clip set is shown too.');
say('');
const AL = {};
for (const name of ['crowd', 'random', 'none']) {
  AL[name] = { test: [], big: [] };
  for (let k = 0; k <= CROWD_ROUNDS; k++) { AL[name].test.push(summary(R.map(r => r.al[name].test[k]))); AL[name].big.push(summary(R.map(r => r.al[name].big[k]))); }
}
say('   condition   labels:      0          30          60          90     (200-clip held-out set)');
for (const name of ['crowd', 'random', 'none']) say(`   ${padE(name, 20)}${AL[name].test.map(s => pad(pct(s.mean), 12)).join('')}`);
say('   condition   labels:      0          30          60          90     (extra 1000-clip set)');
for (const name of ['crowd', 'random', 'none']) say(`   ${padE(name, 20)}${AL[name].big.map(s => pad(pct(s.mean), 12)).join('')}`);
const gain = name => summary(R.map(r => r.al[name].test[1] - r.al[name].test[0]));
const gainB = (name, k) => summary(R.map(r => r.al[name].big[k] - r.al[name].big[0]));
say('');
say(`   One click of the button (30 labels), change on the 200-clip set: crowd ${(gain('crowd').mean * 100).toFixed(1)} pts (range ${(gain('crowd').min * 100).toFixed(1)} to ${(gain('crowd').max * 100).toFixed(1)}),`);
say(`   random ${(gain('random').mean * 100).toFixed(1)} pts, none ${(gain('none').mean * 100).toFixed(1)} pts.`);
say(`   After 90 labels, change on the 1000-clip set: crowd ${(gainB('crowd', 3).mean * 100).toFixed(1)} pts (range ${(gainB('crowd', 3).min * 100).toFixed(1)} to ${(gainB('crowd', 3).max * 100).toFixed(1)}), random ${(gainB('random', 3).mean * 100).toFixed(1)} pts, none ${(gainB('none', 3).mean * 100).toFixed(1)} pts.`);
say('');

// -----------------------------------------------------------------------------------------------------
say('4. REAL NOAA RECORDINGS');
say('   Each file is decoded to 8 kHz mono, then cut by the shipped realWindows() into 1.5 s windows with a');
say('   0.75 s hop (at most 60 windows, so at most the first 45.75 s are analysed). Each window gets the');
say('   network\'s top class. The app seeds realWindows with file size + sample count; that seed only sets the');
say('   synthetic background noise mixed into every window, so results are also shown for 4 neighbouring seeds.');
say('   "Hits" = windows whose top class is the species named in list.json. Because a recording contains');
say('   silences between calls, hits / windows is a detection rate, not an accuracy.');
say('');
const realOut = [];
recs.forEach((rc, ri) => {
  const ti = CLASSES.indexOf(rc.it.truth), nW = rc.dith[0].length, analysed = Math.min(rc.dur, (nW - 1) * 0.75 + 1.5);
  say(`   ${rc.it.file}  (listed as ${rc.it.truth}; ${rc.dur.toFixed(1)} s decoded, ${analysed.toFixed(2)} s analysed in ${nW} windows; app seed ${rc.appSeed})`);
  // tallies with the app seed network and app dither seed
  const tally = preds => { const t = new Array(K).fill(0); for (const p of preds) t[p]++; return t; };
  const t0 = tally(R[0].real[ri].dith[0]);
  say(`     app seed network, app dither seed:  ${CLASSES.map((c, k) => `${c} ${t0[k]}`).join(', ')}`);
  const hitsAll = R.map(r => r.real[ri].dith[0].filter(p => p === ti).length);
  const hitsD = R[0].real[ri].dith.map(ps => ps.filter(p => p === ti).length);
  const whaleAll = R.map(r => r.real[ri].dith[0].filter(p => p < 3).length);
  say(`     hits (top class = ${rc.it.truth}) across ${R.length} networks: mean ${mean(hitsAll).toFixed(1)} of ${nW}, range ${Math.min(...hitsAll)} to ${Math.max(...hitsAll)}`);
  say(`     hits across ${DITHER_OFFSETS.length} dither seeds (app network): ${hitsD.join(', ')}`);
  say(`     windows with any whale class on top, across networks: mean ${mean(whaleAll).toFixed(1)} of ${nW}`);
  const meanT = CLASSES.map((_, k) => mean(R.map(r => r.real[ri].dith[0].filter(p => p === k).length)));
  say(`     mean tally across networks:  ${CLASSES.map((c, k) => `${c} ${meanT[k].toFixed(1)}`).join(', ')}`);
  const ct = tally(R[0].real[ri].centroid);
  say(`     nearest-centroid baseline (app seed): ${CLASSES.map((c, k) => `${c} ${ct[k]}`).join(', ')}`);
  const rec = { file: rc.it.file, truth: rc.it.truth, windows: nW, analysedSec: analysed, decodedSec: rc.dur, appSeed: rc.appSeed, appTally: t0, meanTally: meanT, hitsAcrossNets: hitsAll, hitsAcrossDither: hitsD, centroidTally: ct };
  if (ANNOT[rc.it.file]) {
    const st = rc.status, callIdx = st.map((s, i) => s.status === 'call' ? i : -1).filter(i => i >= 0), noneIdx = st.map((s, i) => s.status === 'none' ? i : -1).filter(i => i >= 0);
    const nPart = st.filter(s => s.status === 'partial').length;
    const rate = (idx, f) => idx.length ? summary(R.map(r => idx.filter(i => f(r.real[ri].dith[0][i])).length / idx.length)) : null;
    const det = rate(callIdx, p => p === ti), anyW = rate(callIdx, p => p < 3), fa = rate(noneIdx, p => p === ti), faW = rate(noneIdx, p => p < 3);
    say(`     annotated: ${callIdx.length} windows with a clear call, ${noneIdx.length} with no event, ${nPart} partial/unclear (excluded)`);
    if (det) say(`       call windows   -> ${rc.it.truth}: ${fmtS(det)}; any whale: ${pct(anyW.mean)}`);
    if (fa) say(`       no-event windows -> ${rc.it.truth}: ${fmtS(fa)}; any whale: ${pct(faW.mean)}`);
    const kinds = [...new Set(callIdx.map(i => st[i].kind))];
    if (kinds.length > 1) for (const kd of kinds) { const idx = callIdx.filter(i => st[i].kind === kd), d = rate(idx, p => p === ti); say(`       ${padE(kd, 14)} (${idx.length} windows) -> ${rc.it.truth}: ${pct(d.mean)} (range ${pct(d.min)} to ${pct(d.max)})`); }
    const rateC = (idx, f) => idx.length ? summary(R.map(r => idx.filter(i => f(r.real[ri].centroid[i])).length / idx.length)) : null;
    const cDet = rateC(callIdx, p => p === ti), cFa = rateC(noneIdx, p => p === ti);
    if (cDet) say(`       nearest-centroid baseline: call windows -> ${rc.it.truth} ${pct(cDet.mean)}${cFa ? `; no-event windows -> ${rc.it.truth} ${pct(cFa.mean)}` : ''}`);
    rec.annot = { call: callIdx.length, none: noneIdx.length, partial: nPart, detRate: det, anyWhaleOnCalls: anyW, truthOnNone: fa, anyWhaleOnNone: faW, centroidDetRate: cDet, centroidTruthOnNone: cFa };
    say('     per window, app seed network, app dither seed (t0 s, annotation, top class, p):');
    const rows = rc.dith[0].map((w, i) => { const p = R[0].real[ri].probs[i], k = argmax(p); return `${w.t0.toFixed(2).padStart(6)} ${padE(st[i].status + (st[i].kind ? ':' + st[i].kind : ''), 20)} ${padE(CLASSES[k], 8)} ${pct(p[k]).padStart(6)}`; });
    for (let i = 0; i < rows.length; i += 2) say('       ' + rows[i] + (rows[i + 1] ? '   |' + rows[i + 1] : ''));
  } else {
    say('     not annotated window by window: by inspection of the full-band spectrogram, calls and whistles');
    say('     overlap through most of the file, and much of their energy lies above 4 kHz, which 8 kHz audio drops.');
  }
  realOut.push(rec); say('');
});

// -----------------------------------------------------------------------------------------------------
say(`Total run time ${secs().toFixed(1)} s.`);

if (JSON_OUT) {
  fs.writeFileSync(JSON_OUT, JSON.stringify({
    indexSha256Prefix: sha, node: process.version, seeds: SEEDS,
    synthetic: { perSeed: R.map(r => ({ seed: r.seed, heldOut: r.appAcc, extra: accOf(r.bigConf), train: r.trainAcc, confusion: r.conf })), heldOut: S1, extra: S1b, train: S1t, pooledConfusion: pooled, snrBreakdown: brk },
    baselines: B, activeLearning: AL, real: realOut, runtimeSec: secs()
  }, null, 1));
  console.log(`Wrote ${JSON_OUT}`);
}
