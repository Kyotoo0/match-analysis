// CS2: match history from Valve's official standings, schedule, tiers and map
// scores from Liquipedia. There is no open source for player kills in CS2.
import { cached, download, writeStore, calibrate, expected, convertBestOf, commonReasons, teamKey, yesNoTrend, findTrend, range, mapLimit, HOUR, DAY } from './core.js';
import { schedule, topTournaments, query, isWithin, bothKnown, stillOn } from './liquipedia.js';
import { seriesPicks, testSeries, fitLength, finalPicks } from './markets.js';

const REPO = 'ValveSoftware/counter-strike_regional_standings';
const raw = p => download(`https://raw.githubusercontent.com/${REPO}/main/live/${p}`, 'github');

// One monthly report holds six months of results for every ranked team.
const snapshot = file => cached(`keep-cs2-v2-${file}`, 3650 * DAY, async () => {
  const [, year] = file.match(/global_(\d{4})/);
  const table = await raw(`${year}/${file}`);
  const rows = [...table.matchAll(/^\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(.*?)\s*\|.*?\((details\/[^)]+)\)/gm)].slice(0, 200);
  const byId = new Map();
  const pages = await mapLimit(rows, 8, r => raw(`${year}/${r[4]}`));
  if (pages.filter(Boolean).length < rows.length * 0.9) throw new Error('Valve standings download was incomplete');
  pages.forEach((page, i) => {
    if (!page) return;
    for (const m of page.matchAll(/^\|\s*\d+\s*\|\s*(\d+)\s*\|\s*(\d{4}-\d\d-\d\d)\s*\|\s*(.*?)\s*\|\s*([WL])\s*\|.*\|\s*([^|]*?)\s*\|\s*$/gm)) {
      const roster = m[5].split(', ').map(s => s.trim()), g = byId.get(m[1]);
      if (g) g.rb ??= roster; // the same match, read from the opponent's page
      else byId.set(m[1], { t: Date.parse(m[2]), n: +m[1], a: teamKey(rows[i][3]), b: teamKey(m[3]), ra: roster, rb: null, win: +(m[4] === 'W') });
    }
  });
  return { rank: rows.map(r => ({ rank: +r[1], key: teamKey(r[3]) })), games: [...byId.values()] };
});

async function valve() {
  const years = [new Date().getUTCFullYear() - 1, new Date().getUTCFullYear()];
  const files = await cached('cs2-files', 12 * HOUR, async () => {
    const out = [];
    for (const y of years) {
      try { for (const f of JSON.parse(await download(`https://api.github.com/repos/${REPO}/contents/live/${y}`, 'github'))) if (/^standings_global_.*\.md$/.test(f.name)) out.push(f.name); }
      catch (e) { if (!/404/.test(e.message)) throw e; } // a new year has no folder yet
    }
    return out.sort();
  }, 60 * DAY);
  const newest = files.at(-1), date = f => Date.parse(f.match(/(\d{4})_(\d\d)_(\d\d)/).slice(1).join('-'));
  const older = files.filter(f => date(f) <= date(newest) - 170 * DAY).at(-1);
  const points = [];
  for (const f of files.filter(f => date(f) > Date.now() - 400 * DAY)) points.push([date(f), await pointsTable(f)]);
  return { now: await snapshot(newest), before: older ? await snapshot(older) : { games: [] }, points };
}

const pointsTable = file => cached(`keep-cs2-points-${file}`, 3650 * DAY, async () => {
  const out = {};
  for (const r of (await raw(`${file.match(/global_(\d{4})/)[1]}/${file}`)).matchAll(/^\|\s*\d+\s*\|\s*(\d+)\s*\|\s*(.*?)\s*\|/gm)) out[teamKey(r[2])] ??= +r[1];
  return out;
});

// CS2 lineups change often, so players carry the rating, not the team name.
// That is blended with the Valve points a team had before the match. The blend
// is chosen on older matches and then scored on the newest 90 days.
function rate(games, points, elite) {
  const now = Date.now(), tune = g => elite(g) && g.t > now - 240 * DAY && g.t < now - 90 * DAY, test = g => elite(g) && g.t >= now - 90 * DAY;
  const pointsAt = (key, t) => { for (let i = points.length - 1; i >= 0; i--) if (points[i][0] < t) return points[i][1][key] ?? 500; return 500; };
  const official = games.map(g => pointsAt(g.a, g.t) - pointsAt(g.b, g.t));
  const lineup = new Map();
  for (const g of games) { if (g.ra) lineup.set(g.a, g.ra); if (g.rb) lineup.set(g.b, g.rb); }
  let best;
  for (const k of [40, 56, 80]) {
    const R = new Map(), avg = ids => ids.reduce((s, x) => s + (R.get(x) ?? 1500), 0) / ids.length;
    const current = new Map();
    const gaps = games.map(g => {
      const A = g.ra ?? current.get(g.a) ?? [g.a], B = g.rb ?? current.get(g.b) ?? [g.b];
      current.set(g.a, A); current.set(g.b, B);
      const gap = avg(A) - avg(B), change = k * (g.win - expected(gap));
      for (const x of A) R.set(x, (R.get(x) ?? 1500) + change);
      for (const x of B) R.set(x, (R.get(x) ?? 1500) - change);
      return gap;
    });
    for (const players of [0.15, 0.25, 0.5, 0.75]) for (const valve of [0, 0.1, 0.15, 0.3]) {
      const chance = i => expected(gaps[i] * players + official[i] * valve);
      let loss = 0, n = 0;
      games.forEach((g, i) => { if (tune(g)) { loss -= Math.log(g.win ? chance(i) : 1 - chance(i)); n++; } });
      if (n) loss /= n;
      if (!best || loss < best.loss) best = { loss, chance, strength: key => 1500 + avg(lineup.get(key) ?? [key]) * players - 1500 * players + pointsAt(key, Infinity) * valve };
    }
  }
  const rows = games.map((g, i) => ({ p: best.chance(i), win: g.win, test: test(g), use: tune(g) || test(g), g })).filter(r => r.use);
  return { strength: best.strength, ...calibrate(rows), tested: rows.filter(r => r.test) };
}

// Every map played at recent top tournaments.
async function recentMaps(top) {
  const start = t => {
    const m = t.dates.match(/^(\w{3})\w* (\d+).*?(\d{4})/);
    return m ? Date.parse(`${m[1]} ${m[2]} ${m[3]} UTC`) : NaN;
  };
  const events = top.filter(t => start(t) < Date.now() && start(t) > Date.now() - 200 * DAY).slice(0, 8);
  const out = [];
  for (const [i, ev] of events.entries()) {
    const title = decodeURIComponent(ev.href.replace('/counterstrike/', '')).replace(/_/g, ' ');
    try {
      out.push(...await cached(`cs2-maps-${title}`, i === 0 ? HOUR : 20 * DAY, async () => {
        const pages = (await query('counterstrike', { action: 'query', list: 'allpages', aplimit: '40', apprefix: title })).query.allpages
          .map(p => p.title).filter(t => (t === title || t.startsWith(title + '/')) && !/qualif|showmatch|statistic/i.test(t)).slice(0, 12);
        if (!pages.length) return [];
        const res = await query('counterstrike', { action: 'query', prop: 'revisions', rvprop: 'content', rvslots: 'main', titles: pages.join('|') });
        return Object.values(res.query.pages).flatMap(p => readMaps(p.revisions?.[0]?.slots.main['*'] ?? ''));
      }, 90 * DAY));
    } catch (e) { console.warn('  cs2 maps:', title, e.message); }
  }
  return out;
}

function readMaps(wikitext) {
  const out = [];
  for (const part of wikitext.split(/\{\{Match\s*(?=\|)/).slice(1)) {
    const a = part.match(/opponent1=\s*\{\{TeamOpponent\|([^|}]+)/)?.[1], b = part.match(/opponent2=\s*\{\{TeamOpponent\|([^|}]+)/)?.[1];
    const when = part.match(/date=\s*(\w+ \d+, \d{4})(?: -\s*(\d+:\d+))?/);
    if (!a || !b || !when) continue;
    const t = Date.parse(`${when[1]} ${when[2] ?? '12:00'} UTC`), maps = [];
    for (const m of part.split(/\|map\d+=\s*\{\{Map/).slice(1)) {
      const map = m.match(/\|map=\s*([^|\n}]+)/)?.[1].trim();
      const sum = n => [...m.matchAll(new RegExp(`\\|(?:o\\d+)?t${n}(?:t|ct)=\\s*(\\d+)`, 'g'))].reduce((s, x) => s + +x[1], 0);
      const x = sum(1), y = sum(2);
      if (map && x !== y && Math.max(x, y) >= 13) maps.push({ map, x, y });
    }
    if (maps.length) out.push({ t, a: a.trim().toLowerCase(), b: b.trim().toLowerCase(), maps });
  }
  return out;
}

// Liquipedia pages use short codes ("vit"); ask it once what each one means.
async function codeNames(codes) {
  const known = await cached('keep-cs2-codes', 3650 * DAY, async () => ({}));
  const missing = codes.filter(c => !(c in known));
  for (let i = 0; i < missing.length; i += 40) {
    const some = missing.slice(i, i + 40);
    const text = (await query('counterstrike', { action: 'expandtemplates', prop: 'wikitext', text: some.map((c, k) => `@@${k}={{Team|${c}}}`).join('\n') })).expandtemplates.wikitext;
    for (const chunk of text.split('@@').slice(1)) known[some[parseInt(chunk, 10)]] = chunk.match(/data-highlighting-class="([^"]+)"/)?.[1] ?? '';
  }
  if (missing.length) writeStore('keep-cs2-codes', { at: Date.now(), value: known });
  return c => teamKey(known[c] || c);
}

function trendsFor(key, series) {
  const mine = series.filter(s => s.a === key || s.b === key).sort((x, y) => y.t - x.t), out = [];
  const maps = mine.flatMap(s => [...s.maps].reverse().map(m => ({ map: m.map, won: (s.a === key) === (m.x > m.y), rounds: m.x + m.y, diff: s.a === key ? m.x - m.y : m.y - m.x })));
  const won = yesNoTrend(maps.map(m => m.won), { minGames: 8, minRate: 0.6 });
  if (won) out.push({ who: 'Team', line: 'won the map', ...won });
  const byMap = new Map();
  for (const m of maps) (byMap.get(m.map) ?? byMap.set(m.map, []).get(m.map)).push(m);
  const pool = [...byMap].filter(([, l]) => l.length >= 3).map(([map, l]) => {
    const last = l.slice(0, 10), hits = last.filter(m => m.won).length;
    return { who: map, line: `${hits}-${last.length - hits} on this map`, hits, n: last.length, strip: last.map(m => ({ hit: m.won })), rate: hits / last.length };
  }).sort((x, y) => y.rate - x.rate || y.n - x.n);
  for (const p of pool.slice(0, 2)) out.push({ ...p, line: `best map, ${p.line}` });
  if (pool.length >= 4) out.push({ ...pool.at(-1), line: `worst map, ${pool.at(-1).line}` });
  const rounds = findTrend(maps.map(m => m.rounds), range(19, 24), { minRate: 0.7, closeness: 0.9 });
  if (rounds) out.push({ who: 'Team', line: `maps with ${rounds.at}+ rounds`, ...rounds });
  const first = yesNoTrend(mine.map(s => (s.a === key) === (s.maps[0].x > s.maps[0].y)), { minRate: 0.7 });
  if (first) out.push({ who: 'Team', line: 'won the first map of the series', ...first });
  return out;
}

export async function build(emit) {
  const top = await topTournaments('counterstrike', 'S-Tier_Tournaments');
  const { now: snap, before, points } = await valve();
  const top50 = new Set(snap.rank.filter(r => r.rank <= 50).map(r => r.key));
  const raws = await recentMaps(top);
  const name = await codeNames([...new Set(raws.flatMap(s => [s.a, s.b]))]);
  const tourney = raws.map(s => ({ ...s, a: name(s.a), b: name(s.b) }));

  // Valve publishes monthly, so add top tournament results that are not in it yet.
  const dayKey = g => [g.a, g.b].sort().join('|');
  const games = [], days = new Map();
  const add = g => {
    const k = dayKey(g), prev = days.get(k) ?? days.set(k, []).get(k);
    const same = prev.find(p => Math.abs(p.t - g.t) <= 1.6 * DAY && p.src !== g.src);
    if (same) { // already in Valve's list: keep its map score for testing the picks
      if (g.w != null && same.w == null) Object.assign(same, same.a === g.a ? { w: g.w, l: g.l } : { w: g.l, l: g.w });
      return;
    }
    prev.push(g); games.push(g);
  };
  for (const g of before.games) add({ ...g, src: 'old' });
  for (const g of snap.games) add({ ...g, src: 'new' });
  for (const s of tourney) {
    const w = s.maps.filter(m => m.x > m.y).length, l = s.maps.length - w;
    if (w !== l) add({ t: s.t, a: s.a, b: s.b, win: +(w > l), w, l, src: 'lp' });
  }
  games.sort((x, y) => x.t - y.t || (y.n ?? 0) - (x.n ?? 0)); // Valve numbers matches newest first

  const t0 = Date.now(), elite = g => top50.has(g.a) && top50.has(g.b);
  const { strength, accuracy, adjust, tested } = rate(games, points, elite);
  const series = tested.filter(r => r.g.w != null).map(r => { const bo = 2 * Math.max(r.g.w, r.g.l) - 1; return { p: convertBestOf(r.adj, bo), bo, w: r.g.w, l: r.g.l }; });
  const rounds = fitLength(tourney.flatMap(s => s.maps.map((mp, i) => ({ t: s.t + i * HOUR, a: s.a, b: s.b, len: mp.x + mp.y }))).sort((x, y) => x.t - y.t), { test: m => m.t >= t0 - 60 * DAY, unit: 'rounds' });
  accuracy.picks = { ...testSeries(series), ...(rounds ? { length: rounds.tested } : {}) };

  const cards = (await schedule('counterstrike')).filter(c => bothKnown(c) && stillOn(c) && isWithin(c.href, top));
  const matches = cards.map(c => {
    const [a, b] = c.names.map(teamKey), count = k => games.filter(g => g.a === k || g.b === k).length;
    const rank = k => snap.rank.find(r => r.key === k)?.rank;
    const m = { id: `cs2-${c.start}-${a}-${b}`, game: 'cs2', event: c.event, start: c.start, live: c.start < t0, detail: null, bo: c.bo, score: c.start < t0 ? c.score : null,
      a: { name: c.names[0], logo: c.logos?.[0], record: rank(a) ? `Valve rank #${rank(a)}` : '' }, b: { name: c.names[1], logo: c.logos?.[1], record: rank(b) ? `Valve rank #${rank(b)}` : '' }, pA: null, reasons: [], warnings: [], trends: { a: [], b: [] }, trendsReady: true, picks: [] };
    if (count(a) < 5 || count(b) < 5) { m.warnings.push('Not enough past matches for a fair prediction'); return m; }
    const ratings = new Map([[a, strength(a)], [b, strength(b)]]);
    m.pA = convertBestOf(adjust(expected(ratings.get(a) - ratings.get(b))), c.bo);
    m.reasons = commonReasons({ a, b, nameA: c.names[0], nameB: c.names[1], games, ratings, h2hDays: 180 });
    m.trends = { a: trendsFor(a, tourney), b: trendsFor(b, tourney) };
    m.picks = finalPicks([...seriesPicks(m.pA, c.bo, c.names), ...(rounds ? rounds.picks(a, b) : [])], accuracy.picks);
    return m;
  });
  emit({ matches, accuracy });
}
