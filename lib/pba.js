// PBA (Philippine Basketball Association): results and schedule from Wikipedia's
// conference pages (CC BY-SA 4.0). Wikipedia has team scores but no player stats,
// so PBA gets win, handicap and total points picks only.
import { cached, download, fitElo, combos, expected, commonReasons, HOUR, DAY } from './core.js';
import { fitPoints, testWinners, finalPicks, seriesPicks } from './markets.js';

const CUPS = ['Philippine Cup', "Commissioner's Cup", "Governors' Cup"];
const FRANCHISES = ['nlex', 'converge', 'san miguel', 'tnt', 'magnolia', 'ginebra', 'rain or shine', 'meralco', 'phoenix', 'northport', 'blackwater', 'terrafirma', 'titan', 'macau', 'hong kong', 'bay area', 'alaska', 'globalport', 'columbian', 'kia', 'mahindra', 'nlx'];
const key = name => { const n = name.toLowerCase(); return FRANCHISES.find(f => n.includes(f))?.replace('nlx', 'nlex') ?? n.replace(/[^a-z]/g, ''); };
const plain = s => s.replace(/'''?/g, '').replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/\{\{[^}]*\}\}/g, '').trim();
const MONTHS = 'January February March April May June July August September October November December'.split(' ');

async function pages() {
  const y = new Date().getUTCFullYear(), titles = [];
  for (let year = y - 2; year <= y + 1; year++) for (const cup of CUPS) titles.push(`${year} PBA ${cup}`, `${year - 1}–${String(year).slice(2)} PBA ${cup}`);
  const out = [];
  for (let i = 0; i < titles.length; i += 20) {
    const url = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', prop: 'revisions', rvprop: 'content', rvslots: 'main', redirects: '1', titles: titles.slice(i, i + 20).join('|') });
    const j = JSON.parse(await download(url, 'wikipedia'));
    for (const p of j.query.pages) if (!p.missing && p.revisions) out.push({ title: p.title, text: p.revisions[0].slots.main.content });
  }
  return out;
}

function readPage({ title, text }) {
  const span = text.match(/\|\s*duration\s*=\s*([A-Z][a-z]+ \d{1,2}, \d{4})/);
  const start = span ? Date.parse(span[1] + ' 12:00 UTC') : NaN;
  if (!Number.isFinite(start)) return { games: [], next: [] };
  const games = [], next = [];
  // Playoff and scheduled games: {{basketballbox ...}} has the date, but no year.
  for (const box of text.split(/\{\{\s*basketballbox/i).slice(1)) {
    const body = box.slice(0, box.search(/\n\}\}/) + 1 || 2000);
    const field = k => body.match(new RegExp(`\\|\\s*${k}\\s*=\\s*([^|\\n]*(?:\\[\\[[^\\]]*\\]\\][^|\\n]*)*)`))?.[1]?.trim() ?? '';
    const d = field('date').match(/([A-Z][a-z]+) (\d{1,2})/);
    if (!d || !MONTHS.includes(d[1])) continue;
    let t = Date.parse(`${d[1]} ${d[2]}, ${new Date(start).getUTCFullYear()} 12:00 UTC`);
    if (t < start - 20 * DAY) t = Date.parse(`${d[1]} ${d[2]}, ${new Date(start).getUTCFullYear() + 1} 12:00 UTC`);
    const tm = field('time').match(/(\d{1,2}):(\d{2})\s*([ap])\.?m/i);
    t = t - 12 * HOUR + (tm ? ((+tm[1] % 12) + (/p/i.test(tm[3]) ? 12 : 0)) * HOUR + +tm[2] * 60_000 : 19.5 * HOUR) - 8 * HOUR; // Manila time
    const A = plain(field('team1')), B = plain(field('team2')), sa = parseInt(plain(field('score1')), 10), sb = parseInt(plain(field('score2')), 10);
    if (!A || !B) continue;
    if (Number.isFinite(sa) && Number.isFinite(sb)) games.push({ t, A, B, sa, sb, timeKnown: !!tm });
    else next.push({ t, A, B, timeKnown: !!tm, event: title.replace(/^\d{4}(–\d{2})? PBA /, '') });
  }
  // Elimination round: a results grid with no dates. Spread its games across the
  // weeks before the first playoff game so they keep roughly the right order.
  const names = Object.fromEntries([...text.matchAll(/\|\s*name_([A-Z]+)\s*=\s*([^\n]+)/g)].map(m => [m[1], plain(m[2])]));
  const cells = [...text.matchAll(/\|\s*m(\d+)_([A-Z]+)_([A-Z]+)\s*=\s*(?:\[\[[^|\]]*\|)?(\d+)\s*[–-]\s*(\d+)/g)];
  const end = Math.min(...games.map(g => g.t), start + 75 * DAY), rounds = Math.max(1, ...cells.map(c => +c[1]));
  for (const [, n, x, y, s1, s2] of cells) {
    if (x > y || !names[x] || !names[y]) continue; // each game is listed by both teams; keep one copy
    games.push({ t: start + (end - start) * (+n - 0.5) / rounds, A: names[x], B: names[y], sa: +s1, sb: +s2, grid: true });
  }
  return { games, next };
}

export async function build(emit) {
  const all = (await cached('pba-pages', 2 * HOUR, pages, 10 * DAY)).map(readPage);
  const seen = new Set(), names = new Map();
  const games = all.flatMap(p => p.games).filter(g => g.sa !== g.sb).sort((x, y) => x.t - y.t).filter(g => {
    const k = `${Math.round(g.t / DAY)}|${[key(g.A), key(g.B)].sort()}|${[g.sa, g.sb].sort()}`;
    if (seen.has(k)) return false; seen.add(k); return true;
  }).map(g => {
    for (const n of [g.A, g.B]) if (!names.has(key(n)) || n.length < names.get(key(n)).length) names.set(key(n), n);
    return { t: g.t, a: key(g.A), b: key(g.B), sa: g.sa, sb: g.sb, win: +(g.sa > g.sb), margin: Math.abs(g.sa - g.sb) };
  });
  if (games.length < 150) throw new Error('Too few PBA results could be read from Wikipedia');
  const now = Date.now(), cut = now - 150 * DAY;
  const { ratings, settings, accuracy, adjust, tested } = fitElo(games, combos({ k: [12, 18, 24, 32], scale: [0.6, 0.8, 1, 1.2] }), { tune: g => g.t < cut, test: g => g.t >= cut });
  const points = fitPoints(games, settings, adjust, { test: g => g.t >= cut });
  accuracy.picks = { ...testWinners(tested), ...(points?.tested ?? {}) };

  const next = all.flatMap(p => p.next).filter(g => g.t > now - 3 * HOUR && g.t < now + 10 * DAY).sort((x, y) => x.t - y.t);
  const count = k => games.filter(g => g.a === k || g.b === k).length;
  const matches = next.map(g => {
    const a = key(g.A), b = key(g.B), A = names.get(a) ?? g.A, B = names.get(b) ?? g.B;
    const m = { id: `pba-${g.t}-${a}-${b}`, game: 'pba', event: g.event, start: g.t, live: g.t < now, detail: null, bo: null, score: null,
      a: { name: A }, b: { name: B }, pA: null, reasons: [], warnings: g.timeKnown ? [] : ['Start time not listed yet; shown as 7:30 PM Manila time'], trends: { a: [], b: [] }, trendsReady: true, picks: [] };
    if (count(a) < 8 || count(b) < 8) { m.warnings.push('Not enough past games for a fair prediction'); return m; }
    m.pA = adjust(expected(((ratings.get(a) ?? 1500) - (ratings.get(b) ?? 1500)) * ratings.trust(a, b), settings.scale));
    m.reasons = commonReasons({ a, b, nameA: A, nameB: B, games, ratings, unit: 'games', h2hDays: 400 });
    m.picks = finalPicks([...seriesPicks(m.pA, null, [A, B]), ...(points ? points.picks(a, b, m.pA, [A, B]) : [])], accuracy.picks);
    return m;
  });
  emit({ matches, accuracy });
}
