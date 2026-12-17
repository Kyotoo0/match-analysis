// Valorant: schedule from Liquipedia, results from VLR.gg.
// Only VCT, Masters and Champions are shown.
import { cached, download, readStore, writeStore, decode, fitElo, combos, expected, convertBestOf, commonReasons, teamKey, yesNoTrend, findTrend, range, MIN, DAY } from './core.js';
import { schedule, bothKnown, stillOn } from './liquipedia.js';
import { seriesPicks, testSeries, finalPicks } from './markets.js';

const FIRST_RUN_PAGES = 140;
const text = s => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function readResults(html) {
  const out = [];
  let day = NaN;
  for (const block of html.split(/(?=<div class="wf-label mod-large">)|(?=<a href="\/\d+\/[^"]*" class="wf-module-item match-item)/)) {
    const label = block.match(/^<div class="wf-label mod-large">\s*([^<]+)/);
    if (label) { day = Date.parse(label[1].trim() + ' UTC'); continue; }
    const id = block.match(/^<a href="\/(\d+)\//)?.[1];
    if (!id) continue;
    const names = [...block.matchAll(/<div class="text-of">([\s\S]*?)<\/div>/g)].slice(0, 2).map(m => text(m[1]));
    const scores = [...block.matchAll(/match-item-vs-team-score[^>]*>\s*(\d+)/g)].map(m => +m[1]);
    const event = text(block.match(/match-item-event text-of">[\s\S]*?<\/div>([\s\S]*?)<\/div>/)?.[1] ?? '');
    if (names.length === 2 && scores.length === 2 && scores[0] !== scores[1] && Number.isFinite(day)) out.push({ id: +id, t: day, names, scores, event });
  }
  return out;
}

// First run reads about six months of results (a few minutes); later runs only the newest pages.
async function loadResults(onProgress) {
  const store = readStore('keep-val-results') ?? { at: 0, page: 0, list: [] };
  const byId = new Map(store.list.map(m => [m.id, m]));
  const save = () => {
    store.list = [...byId.values()].filter(m => m.t > Date.now() - 400 * DAY).sort((a, b) => a.t - b.t || a.id - b.id);
    writeStore('keep-val-results', store);
  };
  const fetchPage = async p => readResults(await download(`https://www.vlr.gg/matches/results?page=${p}`, 'vlr'));
  if (Date.now() - store.at > 15 * MIN) {
    for (let p = 1; p <= 20; p++) {
      const rows = await fetchPage(p);
      if (!rows.length) throw new Error('VLR results page could not be read');
      const fresh = rows.filter(r => !byId.has(r.id)).length;
      rows.forEach(r => byId.set(r.id, r));
      if (fresh === 0 || store.list.length === 0) break;
    }
    store.at = Date.now();
    save();
  }
  while (store.page < FIRST_RUN_PAGES) {
    store.page++;
    for (const r of await fetchPage(store.page)) byId.set(r.id, r);
    if (store.page % 10 === 0) { save(); onProgress(store.page / FIRST_RUN_PAGES); }
  }
  save();
  return store.list;
}

// Map scores and team logos for one finished match.
const matchStats = id => cached(`val-match-${id}`, 300 * DAY, async () => {
  const html = await download(`https://www.vlr.gg/${id}`, 'vlr');
  const teams = [...html.matchAll(/match-header-link-name mod-\d">\s*<div class="wf-title-med[^"]*">([\s\S]*?)<\/div>/g)].map(m => text(m[1]));
  const logos = [...html.matchAll(/<a class="match-header-link [\s\S]*?<img src="([^"]+)"/g)].map(m => m[1].replace(/^\/\//, 'https://'));
  const maps = [];
  for (const block of html.split(/class="vm-stats-game /).slice(1)) {
    const game = block.match(/data-game-id="(\w+)"/)?.[1];
    if (!game || game === 'all') continue;
    const map = text(block.match(/class="map">[\s\S]*?<span[^>]*>([\s\S]*?)(?:<span|<\/span>)/)?.[1] ?? '');
    const scores = [...block.matchAll(/class="score[^"]*"[^>]*>\s*(\d+)/g)].map(m => +m[1]).slice(0, 2);
    if (scores.length === 2) maps.push({ map, scores });
  }
  return { teams, logos, maps };
});

async function trendsFor(key, results) {
  const mine = results.filter(m => m.names.some(n => teamKey(n) === key)).slice(-8).reverse();
  const maps = [];
  let logo = null;
  for (const m of mine) {
    let s;
    try { s = await matchStats(m.id); } catch { continue; }
    const side = s.teams.findIndex(n => teamKey(n) === key);
    if (side < 0) continue;
    logo ??= s.logos[side];
    for (const mp of [...s.maps].reverse()) maps.push({ won: mp.scores[side] > mp.scores[1 - side], rounds: mp.scores[0] + mp.scores[1] });
  }
  const out = [];
  const won = yesNoTrend(maps.map(m => m.won), { minRate: 0.6 });
  if (won) out.push({ who: 'Team', line: 'won the map', ...won });
  const rounds = findTrend(maps.map(m => m.rounds), range(19, 24), { minGames: 6, minRate: 0.7, closeness: 0.9 });
  if (rounds) out.push({ who: 'Team', line: `maps with ${rounds.at}+ rounds`, ...rounds });
  return { logo, trends: out };
}

const isTop = href => /^\/valorant\/(VCT|VALORANT_Champions|Masters)\//i.test(href ?? '') || /\/(Masters|Champions)(\/|_|$)/.test(href ?? '') && /VCT|Champions_Tour/i.test(href);

export async function build(emit, progress) {
  const cards = (await schedule('valorant')).filter(c => bothKnown(c) && stillOn(c) && isTop(c.href));
  const results = await loadResults(p => progress(`Reading past Valorant matches, ${Math.round(p * 100)}%`));
  const games = results.map(m => ({ t: m.t, a: teamKey(m.names[0]), b: teamKey(m.names[1]), win: +(m.scores[0] > m.scores[1]), event: m.event, w: m.scores[0], l: m.scores[1], bo: 2 * Math.max(...m.scores) - 1 }));
  const t0 = Date.now(), vct = g => /\bVCT\b|Valorant (Masters|Champions)/i.test(g.event);
  const oldest = games[0]?.t ?? t0, cut = oldest + (t0 - oldest) * 0.6;
  const { ratings, settings, accuracy, adjust, tested } = fitElo(games, combos({ k: [24, 36, 48, 64], scale: [0.5, 0.7, 0.85, 1, 1.15], doubt: [0, 10, 20, 40] }), {
    // Challengers feeds teams into VCT, so it helps choose the settings too.
    tune: g => (vct(g) || /challengers/i.test(g.event)) && g.t > oldest + 30 * DAY && g.t < cut, test: g => vct(g) && g.t >= cut,
  });
  accuracy.picks = testSeries(tested.filter(r => r.g.bo <= 5).map(r => ({ p: convertBestOf(r.adj, r.g.bo), bo: r.g.bo, w: r.g.w, l: r.g.l })));
  const matches = cards.map(c => {
    const [a, b] = c.names.map(teamKey), count = k => games.filter(g => g.a === k || g.b === k).length;
    const m = { id: `val-${c.start}-${a}-${b}`, game: 'valorant', event: c.event, start: c.start, live: c.start < t0, detail: null, bo: c.bo, score: c.start < t0 ? c.score : null,
      a: { name: c.names[0], logo: c.logos?.[0] }, b: { name: c.names[1], logo: c.logos?.[1] }, pA: null, reasons: [], warnings: [], trends: { a: [], b: [] }, trendsReady: false, picks: [] };
    if (count(a) < 5 || count(b) < 5) { m.warnings.push('Not enough past matches for a fair prediction'); return m; }
    m.pA = convertBestOf(adjust(expected(((ratings.get(a) ?? 1500) - (ratings.get(b) ?? 1500)) * ratings.trust(a, b), settings.scale)), c.bo);
    m.reasons = commonReasons({ a, b, nameA: c.names[0], nameB: c.names[1], games, ratings, h2hDays: 200 });
    m.picks = finalPicks(seriesPicks(m.pA, c.bo, c.names), accuracy.picks);
    return m;
  });
  emit({ matches, accuracy });
  for (const [i, c] of cards.entries()) {
    for (const [side, n] of [['a', c.names[0]], ['b', c.names[1]]]) {
      const r = await trendsFor(teamKey(n), results);
      matches[i][side].logo = r.logo;
      matches[i].trends[side] = r.trends;
    }
    matches[i].trendsReady = true;
  }
  emit({ matches, accuracy });
}
