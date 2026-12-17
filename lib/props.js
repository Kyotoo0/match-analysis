// Player picks such as "Maxey 15+ points". A long streak looks safer than it
// is, so this learns from past games how often such lines hit in the NEXT game,
// and reports how the picks did on games it had not seen.
import { DAY } from './core.js';

const WINDOW = 20, NEED = 8;
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const sigmoid = x => 1 / (1 + Math.exp(-x));

// values: earlier results, newest first.
function describe(values) {
  const w = values.slice(0, WINDOW), avg = mean(w);
  const sd = Math.sqrt(w.reduce((s, v) => s + (v - avg) ** 2, 0) / w.length);
  return { w, avg, recent: mean(w.slice(0, 5)), low: mean([...w].sort((a, b) => a - b).slice(0, 3)), spread: Math.max(sd, avg * 0.15, 0.8) };
}
function features(d, line) {
  const hits = d.w.filter(v => v >= line).length, n = d.w.length;
  return [1, Math.log((hits + 1) / (n - hits + 1)), (d.avg - line + 0.5) / d.spread, (d.recent - line + 0.5) / d.spread, (d.low - line + 0.5) / d.spread];
}

// Logistic regression with a little smoothing.
export function learn(rows) {
  const k = 5; let b = Array(k).fill(0);
  for (let it = 0; it < 12; it++) {
    const H = Array.from({ length: k }, (_, i) => Array.from({ length: k + 1 }, (_, j) => (i === j ? 2 : 0)));
    for (let i = 0; i < k; i++) H[i][k] = -2 * b[i];
    for (const { x, y } of rows) {
      const p = sigmoid(x.reduce((s, v, i) => s + v * b[i], 0)), wt = p * (1 - p);
      for (let i = 0; i < k; i++) { H[i][k] += x[i] * (y - p); for (let j = 0; j < k; j++) H[i][j] += wt * x[i] * x[j]; }
    }
    for (let c = 0; c < k; c++) {
      let m = c; for (let r = c + 1; r < k; r++) if (Math.abs(H[r][c]) > Math.abs(H[m][c])) m = r;
      [H[c], H[m]] = [H[m], H[c]];
      for (let r = 0; r < k; r++) if (r !== c) { const f = H[r][c] / H[c][c]; for (let j = c; j <= k; j++) H[r][j] -= f * H[c][j]; }
    }
    const step = H.map((r, i) => r[k] / r[i]);
    b = b.map((v, i) => v + step[i]);
    if (Math.max(...step.map(Math.abs)) < 1e-5) break;
  }
  return b;
}

// Lines far below the player's average are near-certain but worth almost nothing,
// so a line must be at least this share of the average.
const MIN_SHARE = 0.65;
// Expert picks: lines at about the player's average, only for players who rarely
// fall far short of it. Riskier than the usual picks, but they pay more.
export const EXPERT = { minP: 0.55, share: 0.88, maxSwing: 0.32, hitShare: 0.6 };
function choose(b, values, lines, minP, expert) {
  if (values.length < NEED) return null;
  const d = describe(values);
  if (expert && (d.spread / d.avg > EXPERT.maxSwing || d.avg < 2)) return null; // not steady enough
  let best = null;
  for (const line of lines) {
    if (line > d.avg) break;
    if (line < d.avg * (expert ? EXPERT.share : MIN_SHARE)) continue;
    if (expert && d.w.filter(v => v >= line).length < d.w.length * EXPERT.hitShare) continue;
    const p = sigmoid(features(d, line).reduce((s, v, i) => s + v * b[i], 0));
    if (p >= minP) best = { line, p, hits: d.w.filter(v => v >= line).length, n: d.w.length, avg: +d.avg.toFixed(1), strip: d.w.map(v => ({ v, hit: v >= line })) };
  }
  return best; // the highest line that still clears the bar
}

// series: [{ lines, log: [{ t, v }] newest first }]
export function fitProps(series, { minP = 0.85, testDays = 21, expert = false } = {}) {
  const cut = Date.now() - testDays * DAY, train = [], all = [], trials = [];
  for (const s of series) for (let i = 0; i + NEED < s.log.length + 0; i++) {
    const values = s.log.slice(i + 1, i + 1 + WINDOW).map(r => r.v);
    if (values.length < NEED) break;
    const d = describe(values), next = s.log[i];
    for (const line of s.lines) {
      if (line < d.avg * 0.3 || line > d.avg * 1.3) continue;
      const row = { x: features(d, line), y: +(next.v >= line) };
      all.push(row); if (next.t < cut) train.push(row);
    }
    if (next.t >= cut) trials.push({ values, lines: s.lines, v: next.v });
  }
  if (train.length < 300) return { pick: () => null, tested: { n: 0, right: 0 }, trials: [] };
  const past = learn(train), tested = { n: 0, right: 0, expected: 0 };
  for (const t of trials) {
    const c = choose(past, t.values, t.lines, minP, expert);
    if (c) { tested.n++; tested.expected += c.p; tested.right += t.v >= c.line; }
  }
  tested.expected = tested.n ? Math.round(100 * tested.expected / tested.n) : null;
  tested.pct = tested.n ? Math.round(100 * tested.right / tested.n) : null;
  const now = learn(all);
  return { pick: (values, lines) => choose(now, values, lines, minP, expert), tested };
}
