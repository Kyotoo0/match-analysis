// Mobile Legends: Bang Bang. Results, game lengths and schedule from Liquipedia (CC BY-SA 3.0).
// Only S-Tier events (M-series World Championship, Mid Season Cup) are shown;
// regional leagues (A-Tier) are read too, because that is where teams build their record.
import { cached, fitElo, combos, expected, convertBestOf, commonReasons, teamKey, yesNoTrend, findTrend, range, HOUR, DAY } from './core.js';
import { schedule, topTournaments, isWithin, bothKnown, stillOn, tournamentText, codeNames } from './liquipedia.js';
import { seriesPicks, testSeries, fitLength, finalPicks } from './markets.js';

const WIKI = 'mobilelegends';
const ZONES = { UTC: 0, GMT: 0, CET: 1, CEST: 2, EET: 2, TRT: 3, AST: 3, MSK: 3, GST: 4, ICT: 7, WIB: 7, WITA: 8, PHT: 8, PST: 8, SGT: 8, MYT: 8, CST: 8, HKT: 8, KST: 9, JST: 9, EST: -5, EDT: -4, PDT: -7, BRT: -3 };

function when(part) {
  const m = part.match(/\|date=\s*([A-Z][a-z]+ \d{1,2}, \d{4})(?:\s*-\s*(\d{1,2}:\d{2}))?(?:\s*\{\{abbr\/(\w+)\}\})?/);
  if (!m) return NaN;
  return Date.parse(`${m[1]} ${m[2] ?? '12:00'} UTC`) - (ZONES[m[3]] ?? 8) * HOUR;
}

// Every finished game inside {{Match}} blocks: who won each game and how long it took.
function readMatches(text, event, top) {
  const out = [];
  for (const part of text.split(/\{\{Match\s*(?=\|)/).slice(1)) {
    const a = part.match(/opponent1=\s*\{\{TeamOpponent\|([^|}]+)/)?.[1]?.trim(), b = part.match(/opponent2=\s*\{\{TeamOpponent\|([^|}]+)/)?.[1]?.trim();
    const t = when(part);
    if (!a || !b || !Number.isFinite(t)) continue;
    const games = [];
    for (const g of part.split(/\|map\d+=\s*\{\{Map/).slice(1)) {
      const winner = +g.match(/\|winner=\s*([12])\b/)?.[1] || 0, len = g.match(/\|length=\s*(\d+):(\d{2})/);
      if (winner) games.push({ win: +(winner === 1), len: len ? +len[1] + len[2] / 60 : null });
    }
    if (games.length) out.push({ a: a.toLowerCase(), b: b.toLowerCase(), t, games, event, top });
  }
  return out;
}

const startOf = t => { const m = t.dates.match(/^(\w{3})\w* (\d+).*?(\d{4})/); return m ? Date.parse(`${m[1]} ${m[2]} ${m[3]} UTC`) : NaN; };

async function loadResults() {
  const [s, a] = [await topTournaments(WIKI, 'S-Tier_Tournaments'), await topTournaments(WIKI, 'A-Tier_Tournaments').catch(e => (console.warn('  mlbb A-Tier list:', e.message), []))];
  const list = [...s.map(t => ({ ...t, top: true })), ...a.map(t => ({ ...t, top: false }))]
    .filter(t => startOf(t) > Date.now() - 400 * DAY && startOf(t) < Date.now() + 2 * DAY);
  const out = [];
  for (const t of list) {
    const ended = Date.now() - startOf(t) > 75 * DAY;
    try {
      out.push(...await cached(`mlbb-${t.href}`, ended ? 60 * DAY : 2 * HOUR, async () =>
        (await tournamentText(WIKI, t.href)).flatMap(text => readMatches(text, t.name, t.top)), 120 * DAY));
    } catch (e) { console.warn('  mlbb:', t.name, e.message); }
  }
  const name = await codeNames(WIKI, [...new Set(out.flatMap(m => [m.a, m.b]))]);
  const seen = new Set();
  return out.map(m => ({ ...m, a: teamKey(name(m.a)), b: teamKey(name(m.b)), nameA: name(m.a), nameB: name(m.b) }))
    .filter(m => { const k = `${m.t}|${m.a}|${m.b}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => x.t - y.t);
}

function trendsFor(key, maps) {
  const mine = maps.filter(m => m.a === key || m.b === key).slice(-20).reverse(), out = [];
  if (mine.length < 5) return out;
  const won = yesNoTrend(mine.map(m => (m.a === key) === !!m.win), { minGames: 8 });
  if (won) out.push({ who: 'Team', line: 'won the game', ...won });
  const long = findTrend(mine.filter(m => m.len).map(m => Math.round(m.len)), range(10, 25), { minRate: 0.75, closeness: 0.85 });
  if (long) out.push({ who: 'Team', line: `games lasting ${long.at}+ minutes`, ...long });
  return out;
}

export async function build(emit) {
  const results = await loadResults(), now = Date.now();
  if (results.length < 150) throw new Error('Too few Mobile Legends results could be read');
  const series = results.map(m => {
    const w = m.games.filter(g => g.win).length, l = m.games.length - w;
    return { t: m.t, a: m.a, b: m.b, w, l, win: +(w > l), bo: 2 * Math.max(w, l) - 1, top: m.top };
  }).filter(s => s.w !== s.l);
  const maps = results.flatMap(m => m.games.map((g, i) => ({ t: m.t + i * 1800_000, a: m.a, b: m.b, win: g.win, len: g.len, top: m.top })));
  const cut = now - 120 * DAY;
  const { ratings, settings, accuracy, adjust, tested } = fitElo(series, combos({ k: [24, 36, 48, 64], scale: [0.5, 0.7, 0.85, 1, 1.15], doubt: [0, 10, 20] }), {
    tune: g => g.t > now - 330 * DAY && g.t < cut, test: g => g.t >= cut,
  });
  const length = fitLength(maps.filter(m => m.len), { test: m => m.t >= cut });
  accuracy.picks = { ...testSeries(tested.map(r => ({ p: convertBestOf(r.adj, r.g.bo), bo: r.g.bo, w: r.g.w, l: r.g.l }))), ...(length ? { length: length.tested } : {}) };

  const top = await topTournaments(WIKI, 'S-Tier_Tournaments');
  const cards = (await schedule(WIKI)).filter(c => bothKnown(c) && stillOn(c) && isWithin(c.href, top));
  const count = k => series.filter(s => s.a === k || s.b === k).length;
  const matches = cards.map(c => {
    const [a, b] = c.names.map(teamKey);
    const m = { id: `mlbb-${c.start}-${a}-${b}`, game: 'mlbb', event: c.event, start: c.start, live: c.start < now, detail: null, bo: c.bo, score: c.start < now ? c.score : null,
      a: { name: c.names[0], logo: c.logos?.[0] }, b: { name: c.names[1], logo: c.logos?.[1] }, pA: null, reasons: [], warnings: [], trends: { a: trendsFor(a, maps), b: trendsFor(b, maps) }, trendsReady: true, picks: [] };
    if (count(a) < 5 || count(b) < 5) { m.warnings.push('Not enough past matches for a fair prediction'); return m; }
    m.pA = convertBestOf(adjust(expected(((ratings.get(a) ?? 1500) - (ratings.get(b) ?? 1500)) * ratings.trust(a, b), settings.scale)), c.bo);
    m.reasons = commonReasons({ a, b, nameA: c.names[0], nameB: c.names[1], games: series, ratings, h2hDays: 200 });
    m.picks = finalPicks([...seriesPicks(m.pA, c.bo, c.names), ...(length ? length.picks(a, b) : [])], accuracy.picks);
    return m;
  });
  emit({ matches, accuracy });
}
