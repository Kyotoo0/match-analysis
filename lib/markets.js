// Picks besides "who wins": map handicaps, total maps, map length, point
// handicaps and total points. Every kind of pick is tested on past matches the
// model had not seen, and the page never shows a chance above what it achieved.
import { runElo } from './core.js';

// Picks aim for this range: likely, but with lines high enough to be worth taking.
export const BAND = { lo: 0.70, hi: 0.88, target: 0.76 };
const inBand = p => p >= BAND.lo && p <= BAND.hi;
// Each kind of pick is tested at the bolder target first. If it misses too often
// there, it is tested again at the safer one and uses that instead.
const TARGETS = [BAND.target, 0.84];
function pickTarget(run) { // run(target) -> { kind: tested }
  const out = {}, good = t => t && t.n >= 30 && t.pct >= BAND.lo * 100;
  for (const target of TARGETS) for (const [k, t] of Object.entries(run(target))) if (!good(out[k])) out[k] = { ...t, target };
  return out;
}
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const logit = p => Math.log(p / (1 - p));
const normal = z => { // chance a standard normal value is below z
  const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2);
  const q = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - q : q;
};
const fmt = x => (Math.round(x * 2) / 2).toFixed(1);

// ---------- series ----------
// Final map scores when team A wins each map with chance q.
function scores(q, bo) {
  const need = Math.ceil(bo / 2), out = [];
  let c = 1;
  for (let k = 0; k < need; k++) {
    out.push({ a: need, b: k, p: c * q ** need * (1 - q) ** k });
    out.push({ a: k, b: need, p: c * (1 - q) ** need * q ** k });
    c = c * (need + k) / (k + 1);
  }
  return out;
}
const seriesWin = (q, bo) => scores(q, bo).filter(s => s.a > s.b).reduce((s, x) => s + x.p, 0);
function mapChance(p, bo) {
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (seriesWin(mid, bo) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

// Every series pick with its chance. names: [A, B]
export function seriesPicks(pA, bo, [A, B]) {
  const out = [{ kind: 'win', text: `${A} to win`, p: pA, side: 'a' }, { kind: 'win', text: `${B} to win`, p: 1 - pA, side: 'b' }];
  if (!bo || bo < 3 || bo % 2 === 0) return out;
  const sc = scores(mapChance(pA, bo), bo), P = f => sc.filter(f).reduce((s, x) => s + x.p, 0);
  for (const h of bo === 3 ? [1.5] : [1.5, 2.5]) {
    out.push({ kind: 'handicap', text: `${A} -${h} maps`, note: `${A} win by ${Math.ceil(h)}+ maps`, p: P(s => s.a - s.b > h), side: 'a' });
    out.push({ kind: 'handicap', text: `${B} +${h} maps`, note: h === 1.5 && bo === 3 ? `${B} win at least one map` : `${B} lose by ${Math.floor(h)} map or less, or win`, p: P(s => s.b - s.a > -h), side: 'b' });
    out.push({ kind: 'handicap', text: `${B} -${h} maps`, note: `${B} win by ${Math.ceil(h)}+ maps`, p: P(s => s.b - s.a > h), side: 'b' });
    out.push({ kind: 'handicap', text: `${A} +${h} maps`, note: h === 1.5 && bo === 3 ? `${A} win at least one map` : `${A} lose by ${Math.floor(h)} map or less, or win`, p: P(s => s.a - s.b > -h), side: 'a' });
  }
  for (const t of bo === 3 ? [2.5] : [3.5, 4.5]) {
    out.push({ kind: 'maps', text: `Over ${t} maps`, note: `${Math.ceil(t)} or more maps played`, p: P(s => s.a + s.b > t) });
    out.push({ kind: 'maps', text: `Under ${t} maps`, note: `${Math.floor(t)} or fewer maps played`, p: P(s => s.a + s.b < t) });
  }
  return out;
}

// Scores the picks on past series. rows: [{ p (chance A wins, already adjusted), bo, w, l }]
export function testSeries(rows) {
  return pickTarget(target => {
    const tested = {};
    for (const r of rows) for (const c of best(seriesPicks(r.p, r.bo, ['A', 'B']), target)) {
      const t = (tested[c.kind] ??= { n: 0, right: 0, expected: 0 });
      t.n++; t.expected += c.p; t.right += +hit(c.text, r.w, r.l);
    }
    return finish(tested);
  });
}
function hit(text, w, l) {
  const [, who, sign, h] = text.match(/^(A|B) ([+-])([\d.]+) maps$/) ?? [];
  if (who) { const d = who === 'A' ? w - l : l - w; return sign === '-' ? d > +h : d > -h; }
  const [, ou, t] = text.match(/^(Over|Under) ([\d.]+) maps$/) ?? [];
  if (ou) return ou === 'Over' ? w + l > +t : w + l < +t;
  return text.startsWith('A') ? w > l : l > w;
}

// Winner picks on past matches. rows: fitElo's tested list, with adj filled in.
export function testWinners(rows, convert = p => p) {
  const t = { n: 0, right: 0, expected: 0 };
  for (const r of rows) {
    if (r.adj == null) continue;
    const p = convert(r.adj, r.g), fav = Math.max(p, 1 - p);
    if (!inBand(fav)) continue;
    t.n++; t.expected += fav; t.right += +((p >= 0.5) === !!r.win);
  }
  return t.n ? finish({ win: t }) : {};
}

// The single best pick of each kind for a match: the one nearest the target chance.
// target: one number, or { kind: number }.
export function best(list, target = BAND.target) {
  const by = {}, aim = k => (typeof target === 'number' ? target : target?.[k]) ?? BAND.target;
  for (const c of list) {
    if (!inBand(c.p)) continue;
    const cur = by[c.kind], g = aim(c.kind);
    if (!cur || Math.abs(c.p - g) < Math.abs(cur.p - g)) by[c.kind] = c;
  }
  return Object.values(by);
}
const finish = tested => {
  for (const t of Object.values(tested)) { t.pct = Math.round(100 * t.right / t.n); t.expected = Math.round(100 * t.expected / t.n); }
  return tested;
};

// ---------- map length (minutes) ----------
// maps: [{ t, a, b, len }] oldest first. Learns each team's usual pace.
export function fitLength(maps, { test, unit = 'minutes' }) {
  const hist = new Map(), global = [], resid = [], trials = [];
  const expect = (a, b) => {
    const g = mean(global.slice(-400));
    const dev = x => { const h = hist.get(x) ?? []; if (h.length < 3) return 0; const r = h.slice(-15); return (mean(r) - g) * r.length / (r.length + 6); };
    return g + dev(a) + dev(b);
  };
  for (const m of maps) {
    if (global.length >= 150) {
      const e = expect(m.a, m.b);
      (test(m) ? trials : resid).push({ e, len: m.len });
    }
    (hist.get(m.a) ?? hist.set(m.a, []).get(m.a)).push(m.len);
    (hist.get(m.b) ?? hist.set(m.b, []).get(m.b)).push(m.len);
    global.push(m.len);
  }
  if (resid.length < 150 || trials.length < 30) return null;
  const sorted = list => list.map(r => r.len - r.e).sort((x, y) => x - y);
  const picks = (e, err) => {
    const over = L => err.filter(d => e + d > L).length / err.length, out = [];
    for (let L = Math.floor(e) - 20 + 0.5; L < e + 20; L += 1) {
      const p = over(L);
      const rounds = unit === 'rounds';
      if (L > 0) out.push({ kind: 'length', text: `Map 1 over ${fmt(L)} ${unit}`, note: rounds ? `First map has ${Math.ceil(L)} or more rounds` : `First map lasts longer than ${fmt(L)} ${unit}`, p, line: L, over: true });
      if (L > 0) out.push({ kind: 'length', text: `Map 1 under ${fmt(L)} ${unit}`, note: rounds ? `First map has ${Math.floor(L)} rounds or fewer` : `First map ends before ${fmt(L)} ${unit}`, p: 1 - p, line: L, over: false });
    }
    return out;
  };
  const before = sorted(resid);
  const tested = pickTarget(target => {
    const x = { n: 0, right: 0, expected: 0 };
    for (const t of trials) for (const c of best(picks(t.e, before), target)) { x.n++; x.expected += c.p; x.right += +(c.over ? t.len > c.line : t.len < c.line); }
    return x.n ? finish({ x }) : {};
  }).x ?? { n: 0, right: 0, expected: 0, pct: 0 };
  const all = sorted([...resid, ...trials]);
  return { picks: (a, b) => picks(expect(a, b), all), tested, average: +mean(global.slice(-400)).toFixed(1) };
}

// ---------- basketball points ----------
// games: [{ t, a, b, sa, sb, home, season }] oldest first, the same list the
// ratings were fitted on. Uses the ratings' pre-game chance to guess the margin.
export function fitPoints(games, settings, adjust, { test }) {
  const pre = new Map();
  runElo(games, settings, (g, p) => pre.set(g, adjust(p)));
  const form = new Map(), get = x => form.get(x) ?? [];
  const rows = [];
  for (const g of games) {
    const fa = get(g.a), fb = get(g.b);
    if (fa.length >= 5 && fb.length >= 5) {
      const off = f => mean(f.slice(-15).map(x => x[0])), def = f => mean(f.slice(-15).map(x => x[1]));
      rows.push({ g, x: logit(Math.min(0.99, Math.max(0.01, pre.get(g)))), margin: g.sa - g.sb, total: g.sa + g.sb, guess: (off(fa) + def(fb) + off(fb) + def(fa)) / 2, test: test(g) });
    }
    (form.get(g.a) ?? form.set(g.a, []).get(g.a)).push([g.sa, g.sb]);
    (form.get(g.b) ?? form.set(g.b, []).get(g.b)).push([g.sb, g.sa]);
  }
  const train = rows.filter(r => !r.test), trial = rows.filter(r => r.test);
  if (train.length < 100 || trial.length < 30) return null;
  const fit = list => {
    const slope = list.reduce((s, r) => s + r.x * r.margin, 0) / list.reduce((s, r) => s + r.x * r.x, 0);
    const sdM = Math.sqrt(mean(list.map(r => (r.margin - slope * r.x) ** 2)));
    const bias = mean(list.map(r => r.total - r.guess)), sdT = Math.sqrt(mean(list.map(r => (r.total - r.guess - bias) ** 2)));
    return { slope, sdM, bias, sdT };
  };
  const picks = (f, x, guess, [A, B]) => {
    const m = f.slope * x, total = guess + f.bias, out = [];
    for (let h = 0.5; h <= 25; h += 1) {
      out.push({ kind: 'handicap', text: `${A} -${h}`, note: `${A} win by ${Math.ceil(h)}+ points`, p: 1 - normal((h - m) / f.sdM), side: 'a', check: (ma) => ma > h });
      out.push({ kind: 'handicap', text: `${B} +${h}`, note: `${B} win, or lose by ${Math.floor(h)} or less`, p: normal((h - m) / f.sdM), side: 'b', check: (ma) => ma < h });
      out.push({ kind: 'handicap', text: `${B} -${h}`, note: `${B} win by ${Math.ceil(h)}+ points`, p: normal((-h - m) / f.sdM), side: 'b', check: (ma) => ma < -h });
      out.push({ kind: 'handicap', text: `${A} +${h}`, note: `${A} win, or lose by ${Math.floor(h)} or less`, p: 1 - normal((-h - m) / f.sdM), side: 'a', check: (ma) => ma > -h });
    }
    for (let L = Math.round(total) - 40 + 0.5; L < total + 40; L += 1) {
      out.push({ kind: 'total', text: `Over ${L} points`, note: `Both teams score ${Math.ceil(L)}+ together`, p: 1 - normal((L - total) / f.sdT), check: (_, t) => t > L });
      out.push({ kind: 'total', text: `Under ${L} points`, note: `Both teams score ${Math.floor(L)} or less together`, p: normal((L - total) / f.sdT), check: (_, t) => t < L });
    }
    return out;
  };
  const before = fit(train);
  const tested = pickTarget(target => {
    const out = {};
    for (const r of trial) for (const c of best(picks(before, r.x, r.guess, ['A', 'B']), target)) {
      const t = (out[c.kind] ??= { n: 0, right: 0, expected: 0 });
      t.n++; t.expected += c.p; t.right += +c.check(r.margin, r.total);
    }
    return finish(out);
  });
  const now = fit(rows), latest = form;
  return {
    tested,
    picks: (a, b, pA, names) => {
      const fa = latest.get(a) ?? [], fb = latest.get(b) ?? [];
      if (fa.length < 5 || fb.length < 5) return [];
      const off = f => mean(f.slice(-15).map(x => x[0])), def = f => mean(f.slice(-15).map(x => x[1]));
      return picks(now, logit(Math.min(0.99, Math.max(0.01, pA))), (off(fa) + def(fb) + off(fb) + def(fa)) / 2, names).map(({ check, ...c }) => c);
    },
  };
}

// The picks shown for one match: the best of each kind, never above what that
// kind achieved in testing. tested: { kind: { n, pct } }
export function finalPicks(list, tested, minTested = 30) {
  const aims = Object.fromEntries(Object.entries(tested ?? {}).map(([k, t]) => [k, t.target]));
  return best(list, aims).flatMap(c => {
    const t = tested?.[c.kind];
    if (!t || t.n < minTested || t.pct < BAND.lo * 100) return [];
    const p = Math.min(c.p, t.pct / 100);
    return [{ ...c, p: +p.toFixed(3), est: +c.p.toFixed(3) }];
  });
}
