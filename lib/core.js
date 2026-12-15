// Shared tools: polite cached downloading, strength ratings, and trend finding.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Kept outside the project because the project folder is synced by OneDrive.
export const CACHE_DIR = path.join(os.homedir(), '.match-analysis-cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const USER_AGENT = 'MatchAnalysisApp/1.0 (personal local use)';
export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// ---------- downloading ----------
// Minimum gap between requests per source, so we respect each site's limits.
const GAPS = { liquipediaParse: 31_000, liquipedia: 2_500, leaguepedia: 8_000, wikipedia: 500, vlr: 1_500, opendota: 1_300, espn: 120, github: 80 };
const queues = {};

function throttle(lane, job) {
  const q = (queues[lane] ??= { last: 0, tail: Promise.resolve() });
  const run = q.tail.then(async () => {
    const wait = q.last + GAPS[lane] - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    q.last = Date.now();
  });
  q.tail = run.catch(() => {});
  return run.then(job);
}

export async function download(url, lane) {
  return throttle(lane, async () => {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
    return res.text();
  });
}

const fileFor = key => path.join(CACHE_DIR, key.replace(/[^\w.-]/g, '_') + '.json');

export function readStore(key) {
  try { return JSON.parse(fs.readFileSync(fileFor(key), 'utf8')); } catch { return null; }
}
export function writeStore(key, value) {
  const f = fileFor(key);
  fs.writeFileSync(f + '.tmp', JSON.stringify(value));
  fs.renameSync(f + '.tmp', f);
}

const inFlight = new Map();
// Returns the cached value while fresh; otherwise loads it again. If loading
// fails, falls back to the old copy for up to maxStale.
export function cached(key, ttl, load, maxStale = 2 * DAY) {
  const hit = readStore(key);
  if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.value);
  if (inFlight.has(key)) return inFlight.get(key);
  const p = (async () => {
    try {
      const value = await load();
      writeStore(key, { at: Date.now(), value });
      return value;
    } catch (err) {
      if (hit && Date.now() - hit.at < ttl + maxStale) return hit.value;
      throw err;
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

export function pruneCache() {
  for (const f of fs.readdirSync(CACHE_DIR)) {
    if (f.startsWith('keep')) continue;
    const full = path.join(CACHE_DIR, f);
    try { if (Date.now() - fs.statSync(full).mtimeMs > 21 * DAY) fs.unlinkSync(full); } catch { /* in use */ }
  }
}

// ---------- text ----------
export const decode = s => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&ndash;/g, '–').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#039;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// The same team is written differently by each source.
const ALIASES = { theone: '1win', '1w': '1win', navi: 'natusvincere', nip: 'ninjasinpyjamas', betboom: 'bb', mongolz: 'themongolz', navijunior: 'natusvincerejunior', '9zglobant': '9z' };
export function teamKey(name) {
  const plain = decode(name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const short = plain.replace(/\b(team|esports?|e-sports?|gaming|clan|club)\b/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  const key = short || plain.replace(/[^\p{L}\p{N}]/gu, '');
  return ALIASES[key] ?? key;
}

// ---------- strength ratings (Elo) ----------
// games: [{ t, a, b, win, home?, margin?, season? }] oldest first; win = 1 if a won.
// doubt: how many matches a team needs before we trust its rating. New teams
// move faster and get predictions closer to 50%.
export function runElo(games, { k, scale = 1, home = 0, carry = 1, doubt = 0 }, onGame) {
  const r = new Map(), get = x => r.get(x) ?? 1500, seen = new Map(), count = x => seen.get(x) ?? 0;
  r.trust = (a, b) => { const n = Math.min(count(a), count(b)); return doubt ? n / (n + doubt) : 1; };
  const pace = x => doubt ? 1 + doubt / (count(x) + doubt) : 1;
  let season;
  for (const g of games) {
    if (g.season !== undefined && g.season !== season) {
      if (season !== undefined) for (const [id, v] of r) r.set(id, 1500 + (v - 1500) * carry);
      season = g.season;
    }
    const diff = get(g.a) - get(g.b) + (g.home ? home : 0);
    const p = expected(diff * r.trust(g.a, g.b), scale);
    onGame?.(g, p);
    const winnerDiff = g.win ? diff : -diff;
    const mult = g.margin ? ((g.margin + 3) ** 0.8) / (7.5 + 0.006 * Math.max(-400, winnerDiff)) : 1;
    const change = k * mult * (g.win - expected(diff, 1));
    r.set(g.a, get(g.a) + change * pace(g.a));
    r.set(g.b, get(g.b) - change * pace(g.b));
    seen.set(g.a, count(g.a) + 1); seen.set(g.b, count(g.b) + 1);
  }
  return r;
}
export const expected = (diff, scale = 1) => 1 / (1 + 10 ** (-diff * scale / 400));

// Picks settings on an older slice of games, then measures accuracy on newer
// games the settings were never tuned on.
export function fitElo(games, grid, { tune, test }) {
  const logloss = (p, w) => -Math.log(Math.max(1e-6, w ? p : 1 - p));
  let best;
  for (const s of grid) {
    let sum = 0, n = 0;
    runElo(games, s, (g, p) => { if (tune(g)) { sum += logloss(p, g.win); n++; } });
    const loss = n ? sum / n : 0;
    if (!best || loss < best.loss) best = { loss, s };
  }
  const rows = [];
  const ratings = runElo(games, best.s, (g, p) => { if (tune(g) || test(g)) rows.push({ p, win: g.win, test: test(g), g }); });
  // tested: every tested match with the chance we would have shown (adj).
  return { ratings, settings: best.s, ...calibrate(rows), tested: rows.filter(r => r.test) };
}

// Makes the % honest: looks at how earlier predictions turned out and pulls
// later ones toward 50% if they were too sure. Each tested match is scored
// using only matches before it. rows: [{ p, win, test }] oldest first.
export function calibrate(rows) {
  const logit = p => Math.log(p / (1 - p)), sig = x => 1 / (1 + Math.exp(-x)), clamp = p => Math.min(0.99, Math.max(0.01, p));
  const data = rows.map(r => ({ ...r, x: logit(clamp(r.p)) }));
  const slope = upTo => {
    const past = data.slice(Math.max(0, upTo - 600), upTo);
    let best = { loss: Infinity, s: 1 };
    for (let s = 0.1; s <= 1.31; s += 0.05) {
      let loss = 6 * (s - 1) ** 2; // needs real evidence to move away from "no change"
      for (const r of past) loss -= Math.log(r.win ? sig(r.x * s) : 1 - sig(r.x * s));
      if (loss < best.loss) best = { loss, s };
    }
    return best.s;
  };
  const buckets = {}, strong = { n: 0, right: 0 }; // strong: favourites at 75% or more
  let n = 0, right = 0, loss = 0, s = 1;
  data.forEach((r, i) => {
    if (!r.test) return;
    if (n % 25 === 0) s = slope(i);
    const p = sig(r.x * s), fav = Math.max(p, 1 - p), ok = (p >= 0.5) === !!r.win;
    rows[i].adj = p; // the chance we would have shown before this match
    n++; right += ok; loss -= Math.log(r.win ? p : 1 - p);
    const b = (buckets[fav < 0.6 ? '50-60' : fav < 0.7 ? '60-70' : fav < 0.8 ? '70-80' : '80+'] ??= { n: 0, right: 0 });
    b.n++; b.right += ok;
    if (fav >= 0.75) { strong.n++; strong.right += ok; }
  });
  const final = slope(data.length);
  return {
    adjust: p => sig(logit(clamp(p)) * final),
    accuracy: { tested: n, right, pct: n ? Math.round(100 * right / n) : null, logloss: n ? +(loss / n).toFixed(3) : null, adjust: +final.toFixed(2), buckets, strong },
  };
}

export function combos(options) {
  return Object.entries(options).reduce((acc, [key, vals]) => acc.flatMap(o => vals.map(v => ({ ...o, [key]: v }))), [{}]);
}

// Ratings are learned mostly from best-of-3. Longer series favour the better team.
export function convertBestOf(pBo3, bo) {
  if (!bo || bo === 3) return pBo3;
  const series = (q, n) => {
    const need = Math.ceil(n / 2); let total = 0, c = 1;
    for (let lost = 0; lost < need; lost++) { total += c * q ** need * (1 - q) ** lost; c = c * (need + lost) / (lost + 1); }
    return total;
  };
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (series(mid, 3) < pBo3) lo = mid; else hi = mid; }
  return series((lo + hi) / 2, bo);
}

// ---------- facts ----------
// Everything a team played, newest first, seen from that team's side.
export function teamGames(games, id) {
  const out = [];
  for (let i = games.length - 1; i >= 0; i--) {
    const g = games[i];
    if (g.a === id) out.push({ ...g, opp: g.b, won: !!g.win, atHome: !!g.home });
    else if (g.b === id) out.push({ ...g, opp: g.a, won: !g.win, atHome: false });
  }
  return out;
}
export const wins = list => list.filter(g => g.won).length;
export function streak(list) {
  if (!list.length) return null;
  let n = 0;
  while (n < list.length && list[n].won === list[0].won) n++;
  return { won: list[0].won, n };
}

// Reasons that work for every game: rating gap, form, streak, head to head.
export function commonReasons({ a, b, nameA, nameB, games, ratings, unit = 'matches', h2hDays = 400 }) {
  const out = [], ga = teamGames(games, a), gb = teamGames(games, b);
  const ra = ratings.get(a) ?? 1500, rb = ratings.get(b) ?? 1500;
  if (Math.abs(ra - rb) >= 15) out.push({ side: ra > rb ? 'a' : 'b', text: `${ra > rb ? nameA : nameB} rate stronger based on who they beat and lost to` });
  const n = Math.min(10, ga.length, gb.length);
  if (n >= 5) {
    const wa = wins(ga.slice(0, n)), wb = wins(gb.slice(0, n));
    if (wa !== wb) {
      const [x, hi, lo, y] = wa > wb ? [nameA, wa, wb, nameB] : [nameB, wb, wa, nameA];
      out.push({ side: wa > wb ? 'a' : 'b', text: `Better form: ${x} won ${hi} of last ${n}, ${y} won ${lo}` });
    } else out.push({ side: null, text: `Same form: both won ${wa} of their last ${n}` });
  }
  for (const [side, name, list] of [['a', nameA, ga], ['b', nameB, gb]]) {
    const s = streak(list);
    if (s && s.n >= 3) out.push({ side: s.won ? side : side === 'a' ? 'b' : 'a', text: `${name} ${s.won ? 'have won' : 'have lost'} ${s.n} in a row` });
  }
  const h = ga.filter(g => g.opp === b && Date.now() - g.t < h2hDays * DAY).slice(0, 10);
  if (h.length) {
    const w = wins(h), l = h.length - w;
    out.push({ side: w > l ? 'a' : l > w ? 'b' : null, text: w === l ? `Head to head is even, ${w}-${l}` : `${w > l ? nameA : nameB} ${h.length === 1 ? 'won their only recent meeting' : `lead the last ${h.length} meetings ${Math.max(w, l)}-${Math.min(w, l)}`}` });
  }
  return out;
}

// Finds the most telling "X or more in N of the last M" line in a list of
// numbers (newest first). Prefers near-perfect runs at a line close to the average.
export function findTrend(values, lines, { minGames = 8, maxGames = 20, minRate = 0.8, closeness = 0.5 } = {}) {
  let best = null;
  const most = Math.min(maxGames, values.length);
  for (let n = minGames; n <= most; n++) {
    const win = values.slice(0, n), avg = win.reduce((s, v) => s + v, 0) / n;
    for (const line of lines) {
      if (line < avg * closeness) continue;
      const hits = win.filter(v => v >= line).length, rate = hits / n;
      if (rate < minRate) continue;
      const score = (line / avg) * rate ** 3 * Math.sqrt(n / maxGames);
      if (!best || score > best.score) best = { at: line, hits, n, avg: +avg.toFixed(1), score, strip: win.map(v => ({ v, hit: v >= line })) };
    }
  }
  return best;
}
export const range = (from, to, step = 1) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

// Trend for yes/no things about a team, e.g. "won the map".
export function yesNoTrend(flags, { minGames = 5, maxGames = 20, minRate = 0.75 } = {}) {
  let best = null;
  for (let n = minGames; n <= Math.min(maxGames, flags.length); n++) {
    const hits = flags.slice(0, n).filter(Boolean).length, rate = hits / n;
    const score = rate ** 2 * Math.sqrt(n / maxGames);
    if (rate >= minRate && (!best || score > best.score)) best = { hits, n, score, strip: flags.slice(0, n).map(hit => ({ hit })) };
  }
  return best;
}

export async function mapLimit(items, limit, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; console.warn('  skipped:', e.message); } }
  }));
  return out;
}
