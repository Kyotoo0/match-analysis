// Bet builders: 5 to 8 player overs and unders in one NBA game, chosen where the
// matchup leans one way. "Matchup" means how much more (or less) a team lets
// players of each position (guards, forwards, centers) do than they usually do.
// The model is learned on older games and tested on the newest three weeks.
import { learn } from './props.js';

export const STATS = { pts: 'points', reb: 'rebounds', ast: 'assists', tpm: 'threes' };
const MIN_AVG = { pts: 6, reb: 3, ast: 2, tpm: 1.2 };
const POS = { G: 'guards', F: 'forwards', C: 'centers' };
const sigmoid = x => 1 / (1 + Math.exp(-x));
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const AIM = 0.74, LO = 0.64, HI = 0.86;

// One player's recent numbers for one stat. list: oldest first.
function describe(list, stat) {
  const w = list.slice(-15).map(r => r[stat]), avg = mean(w);
  const sd = Math.sqrt(mean(w.map(v => (v - avg) ** 2)));
  return { avg, recent: mean(w.slice(-5)), s: Math.max(sd, avg * 0.2, 0.9), min: mean(list.slice(-10).map(r => r.min)) };
}
const features = (d, proj, L) => [1, (d.avg - L) / d.s, (proj - L) / d.s, (d.recent - L) / d.s, (d.min - 28) / 10];
const lines = d => [...new Set([0.55, 0.65, 0.75, 0.85, 0.95, 1.05, 1.15, 1.25, 1.35, 1.45].map(k => Math.floor(d.avg * k) + 0.5))].filter(L => L > 0);
const chance = (b, f) => sigmoid(f.reduce((s, v, i) => s + v * b[i], 0));

// rows: every player line of the season, oldest first:
// { t, gid, pid, name, team, opp, pos, min, pts, reb, ast, tpm }
export function fitBuilder(rows, { testDays = 21 } = {}) {
  const cut = Date.now() - testDays * 864e5;
  const hist = new Map(), allow = new Map(), train = [], all = [], tests = [];
  const edge = (opp, pos, stat) => { const a = allow.get(`${opp}|${pos}|${stat}`); return a ? a.sum / (a.n + 12) : 0; };
  const byGame = new Map();
  for (const r of rows) (byGame.get(r.gid) ?? byGame.set(r.gid, []).get(r.gid)).push(r);
  for (const list of byGame.values()) {
    const cands = [];
    for (const r of list) {
      const h = hist.get(r.pid) ?? [];
      if (h.length < 8) continue;
      for (const stat of Object.keys(STATS)) {
        const d = describe(h, stat);
        if (d.min < 15 || d.avg < MIN_AVG[stat]) continue;
        const proj = d.avg + edge(r.opp, r.pos, stat);
        for (const L of lines(d)) { const row = { x: features(d, proj, L), y: +(r[stat] > L) }; all.push(row); if (r.t < cut) train.push(row); }
        cands.push({ pid: r.pid, name: r.name, team: r.team, opp: r.opp, pos: r.pos, stat, d, proj, e: proj - d.avg, v: r[stat] });
      }
    }
    if (list[0].t >= cut && cands.length) tests.push(cands);
    // Only now learn from this game, so every estimate above used earlier games only.
    for (const r of list) {
      const h = hist.get(r.pid) ?? [];
      if (h.length >= 8) for (const stat of Object.keys(STATS)) {
        const d = describe(h, stat), k = `${r.opp}|${r.pos}|${stat}`, a = allow.get(k) ?? allow.set(k, { sum: 0, n: 0 }).get(k);
        if (d.min >= 15) { a.sum += r[stat] - d.avg; a.n++; }
      }
      h.push(r); hist.set(r.pid, h);
    }
  }
  if (train.length < 2000) return null;
  const past = learn(train), legs = { n: 0, right: 0, expected: 0 }, whole = { n: 0, right: 0, expected: 0 };
  for (const cands of tests) {
    const chosen = choose(cands, past);
    if (!chosen.length) continue;
    let ok = true, prod = 1;
    for (const c of chosen) { const hit = c.over ? c.v > c.line : c.v < c.line; legs.n++; legs.right += hit; legs.expected += c.p; ok &&= hit; prod *= c.p; }
    whole.n++; whole.right += ok; whole.expected += prod;
  }
  const pct = t => t.n ? { ...t, pct: Math.round(100 * t.right / t.n), expected: Math.round(100 * t.expected / t.n) } : t;
  const now = learn(all);
  return {
    tested: { legs: pct(legs), builders: pct(whole) },
    // Candidates for an upcoming game. players: [{ pid, name, pos, side, team, opp }]
    build(players, oppName) {
      const cands = [];
      for (const p of players) {
        const h = hist.get(p.pid) ?? [];
        if (h.length < 8) continue;
        for (const stat of Object.keys(STATS)) {
          const d = describe(h, stat);
          if (d.min < 20 || d.avg < MIN_AVG[stat]) continue;
          const e = edge(p.opp, p.pos, stat);
          cands.push({ ...p, stat, d, proj: d.avg + e, e });
        }
      }
      return choose(cands, now).map(c => ({
        side: c.side, who: c.name, stat: c.stat, over: c.over, line: c.line, p: c.p,
        text: `${c.name} ${c.over ? 'over' : 'under'} ${c.line} ${STATS[c.stat]}`,
        note: `${oppName[c.side]} allow ${POS[c.pos] ?? 'players'} ${Math.abs(c.e).toFixed(1)} ${c.e > 0 ? 'more' : 'fewer'} ${STATS[c.stat]} than usual · average ${c.d.avg.toFixed(1)}`,
      }));
    },
  };
}

// Picks legs where the matchup leans clearly, one per player, the strongest leans
// first, until there are 8 or the combined chance gets too low.
function choose(cands, b) {
  const opts = [];
  for (const c of cands) {
    const lean = (c.proj - c.d.avg) / c.d.s;
    if (Math.abs(lean) < 0.1) continue;
    const over = lean > 0;
    let best = null;
    for (const L of lines(c.d)) {
      if (over && L < c.d.avg * 0.6) continue; // too easy to be worth a leg
      const po = chance(b, features(c.d, c.proj, L)), p = over ? po : 1 - po;
      if (p >= LO && p <= HI && (!best || Math.abs(p - AIM) < Math.abs(best.p - AIM))) best = { line: L, p, over };
    }
    if (best) opts.push({ ...c, ...best, lean: Math.abs(lean) });
  }
  opts.sort((x, y) => y.lean - x.lean);
  const out = [], used = new Set();
  let prod = 1;
  for (const o of opts) {
    if (used.has(o.pid) || out.length >= 8) continue;
    if (out.length >= 5 && prod * o.p < 0.1) break;
    out.push(o); used.add(o.pid); prod *= o.p;
  }
  return out.length >= 5 ? out : [];
}
