// Dota 2: results from OpenDota, schedule and tiers from Liquipedia.
import { cached, download, readStore, writeStore, fitElo, combos, expected, convertBestOf, commonReasons, teamKey, findTrend, yesNoTrend, range, HOUR, DAY } from './core.js';
import { schedule, topTournaments, isWithin, bothKnown, stillOn } from './liquipedia.js';
import { seriesPicks, testSeries, fitLength, finalPicks } from './markets.js';

async function sql(q) {
  const j = JSON.parse(await download('https://api.opendota.com/api/explorer?sql=' + encodeURIComponent(q), 'opendota'));
  if (j.err) throw new Error('OpenDota: ' + j.err);
  return j.rows;
}

// All pro maps of the past year; after the first run only new ones are downloaded.
async function loadMaps() {
  const store = readStore('keep-dota-maps') ?? { at: 0, maps: [] };
  if (Date.now() - store.at > 20 * 60_000) {
    const from = store.maps.length ? store.maps.at(-1)[1] - 2 * 86_400 : Math.floor((Date.now() - 365 * DAY) / 1000);
    try {
      const rows = await sql(`select m.match_id,m.start_time,m.radiant_win,m.radiant_team_id r,m.dire_team_id d,m.series_id s,m.duration,m.radiant_score rs,m.dire_score ds,l.name from matches m left join leagues l using(leagueid) where m.start_time>${from} and m.radiant_team_id is not null and m.dire_team_id is not null`);
      const byId = new Map(store.maps.map(m => [m[0], m]));
      for (const x of rows) byId.set(x.match_id, [x.match_id, x.start_time, +x.radiant_win, x.r, x.d, x.s, x.duration, x.rs + x.ds, x.name]);
      const oldest = (Date.now() - 400 * DAY) / 1000;
      store.maps = [...byId.values()].filter(m => m[1] > oldest).sort((a, b) => a[1] - b[1]);
      store.at = Date.now();
      writeStore('keep-dota-maps', store);
    } catch (e) { if (!store.maps.length) throw e; }
  }
  return store.maps.map(([id, t, win, r, d, s, dur, kills, league]) => ({ id, t: t * 1000, win, r, d, s, dur, kills, league: league ?? '' }));
}

const teamNames = () => cached('dota-teams', 6 * HOUR, () =>
  sql(`select t.team_id,t.name,t.logo_url from teams t where t.team_id in (select radiant_team_id from matches where start_time>${Math.floor(Date.now() / 1000) - 120 * 86_400} union select dire_team_id from matches where start_time>${Math.floor(Date.now() / 1000) - 120 * 86_400})`));

function toSeries(maps) {
  const groups = new Map();
  for (const m of maps) {
    const key = m.s ? `${m.s}-${Math.min(m.r, m.d)}-${Math.max(m.r, m.d)}` : 'm' + m.id;
    const g = groups.get(key) ?? groups.set(key, { t: m.t, a: m.r, b: m.d, w: 0, l: 0, league: m.league }).get(key);
    if ((m.r === g.a) === !!m.win) g.w++; else g.l++;
  }
  return [...groups.values()].filter(g => g.w !== g.l).map(g => ({ ...g, win: +(g.w > g.l), bo: 2 * Math.max(g.w, g.l) - 1 })).sort((x, y) => x.t - y.t);
}

const TOP = /dreamleague(?!.*(division 2|qualif))|the international 20|blast slam|pgl wallachia|esl one|fissure|esports world cup|clavision|riyadh/i;
const mapsOf = (maps, id) => maps.filter(m => m.r === id || m.d === id).reverse();

function trendsFor(id, maps) {
  const mine = mapsOf(maps, id).slice(0, 20), out = [];
  if (mine.length < 5) return out;
  const won = yesNoTrend(mine.map(m => (m.r === id) === !!m.win), { minGames: 8 });
  if (won) out.push({ who: 'Team', line: 'won the map', ...won });
  const long = findTrend(mine.map(m => Math.round(m.dur / 60)), range(25, 50, 5), { minRate: 0.75, closeness: 0.82 });
  if (long) out.push({ who: 'Team', line: `maps lasting ${long.at}+ minutes`, ...long });
  return out;
}

export async function build(emit) {
  const [maps, names] = [await loadMaps(), await teamNames()];
  const series = toSeries(maps), now = Date.now();
  const recentTop = g => TOP.test(g.league) && g.t >= now - 90 * DAY;
  const { ratings, settings, accuracy, adjust, tested } = fitElo(series, combos({ k: [24, 36, 48, 64], scale: [0.5, 0.7, 0.85, 1, 1.15], doubt: [0, 10, 20, 40] }), {
    tune: g => TOP.test(g.league) && g.t > now - 240 * DAY && g.t < now - 90 * DAY,
    test: recentTop,
  });
  const length = fitLength(maps.map(m => ({ t: m.t, a: m.r, b: m.d, len: m.dur / 60, top: TOP.test(m.league) })), { test: m => m.top && m.t >= now - 90 * DAY });
  accuracy.picks = { ...testSeries(tested.map(r => ({ p: convertBestOf(r.adj, r.g.bo), bo: r.g.bo, w: r.g.w, l: r.g.l }))), ...(length ? { length: length.tested } : {}) };

  const lastSeen = new Map();
  for (const m of maps) { lastSeen.set(m.r, m.t); lastSeen.set(m.d, m.t); }
  const idFor = name => names.filter(t => teamKey(t.name ?? '') === teamKey(name)).sort((x, y) => (lastSeen.get(y.team_id) ?? 0) - (lastSeen.get(x.team_id) ?? 0))[0];

  const top = await topTournaments('dota2', 'Tier_1_Tournaments');
  const cards = (await schedule('dota2')).filter(c => bothKnown(c) && stillOn(c) && isWithin(c.href, top));
  const matches = [];
  for (const c of cards) {
    const [A, B] = c.names.map(idFor);
    const m = { id: `dota-${c.start}-${c.names.map(teamKey).join('-')}`, game: 'dota2', event: c.event, start: c.start, live: c.start < now, detail: null, bo: c.bo, score: c.start < now ? c.score : null,
      a: { name: c.names[0], logo: c.logos?.[0] ?? A?.logo_url }, b: { name: c.names[1], logo: c.logos?.[1] ?? B?.logo_url }, pA: null, reasons: [], warnings: [], trends: { a: [], b: [] }, trendsReady: true, picks: [] };
    matches.push(m);
    if (!A || !B || series.filter(g => [g.a, g.b].includes(A.team_id)).length < 5 || series.filter(g => [g.a, g.b].includes(B.team_id)).length < 5) { m.warnings.push('Not enough past matches for a fair prediction'); continue; }
    const a = A.team_id, b = B.team_id;
    m.pA = convertBestOf(adjust(expected(((ratings.get(a) ?? 1500) - (ratings.get(b) ?? 1500)) * ratings.trust(a, b), settings.scale)), c.bo);
    m.reasons = commonReasons({ a, b, nameA: c.names[0], nameB: c.names[1], games: series, ratings, h2hDays: 180 });
    m.trends = { a: trendsFor(a, maps), b: trendsFor(b, maps) };
    m.picks = finalPicks([...seriesPicks(m.pA, c.bo, c.names), ...(length ? length.picks(a, b) : [])], accuracy.picks);
  }
  emit({ matches, accuracy });
}
