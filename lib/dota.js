// Dota 2: results and player stats from OpenDota, schedule and tiers from Liquipedia.
import { cached, download, readStore, writeStore, fitElo, combos, expected, convertBestOf, commonReasons, teamKey, findTrend, yesNoTrend, range, HOUR, DAY } from './core.js';
import { schedule, topTournaments, isWithin, bothKnown, stillOn } from './liquipedia.js';
import { fitProps } from './props.js';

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

const teamNames = () => cached('dota-teams', 12 * HOUR, () =>
  sql(`select t.team_id,t.name,t.logo_url from teams t where t.team_id in (select radiant_team_id from matches where start_time>${Math.floor(Date.now() / 1000) - 120 * 86_400} union select dire_team_id from matches where start_time>${Math.floor(Date.now() / 1000) - 120 * 86_400})`));

function toSeries(maps) {
  const groups = new Map();
  for (const m of maps) {
    const key = m.s ? `${m.s}-${Math.min(m.r, m.d)}-${Math.max(m.r, m.d)}` : 'm' + m.id;
    const g = groups.get(key) ?? groups.set(key, { t: m.t, a: m.r, b: m.d, w: 0, l: 0, league: m.league }).get(key);
    if ((m.r === g.a) === !!m.win) g.w++; else g.l++;
  }
  return [...groups.values()].filter(g => g.w !== g.l).map(g => ({ ...g, win: +(g.w > g.l) })).sort((x, y) => x.t - y.t);
}

const TOP = /dreamleague(?!.*(division 2|qualif))|the international 20|blast slam|pgl wallachia|esl one|fissure|esports world cup|clavision|riyadh/i;

function mapsOf(maps, id) {
  return maps.filter(m => m.r === id || m.d === id).reverse();
}

const players = (a, b, ids) => cached(`dota-players-${a}-${b}-${ids[0]}`, 7 * DAY, () =>
  sql(`select pm.account_id,np.name,np.team_id,pm.match_id,pm.kills,pm.assists,pm.player_slot from player_matches pm left join notable_players np on np.account_id=pm.account_id where pm.match_id in (${ids.join(',')})`));

// Every player's kills and assists at top tournaments, to learn how safe a line is.
const PICK_LINES = { kills: range(3, 15), assists: range(6, 25) };
const topStats = maps => cached('dota-top-stats', 12 * HOUR, async () => {
  const ids = maps.filter(m => TOP.test(m.league) && m.t > Date.now() - 150 * DAY).map(m => m.id), out = [];
  for (let i = 0; i < ids.length; i += 400) {
    const some = ids.slice(i, i + 400);
    for (const r of await sql(`select account_id a,match_id m,kills k,assists s from player_matches where match_id in (${some.join(',')})`)) out.push([r.a, r.m, r.k, r.s]);
  }
  return out;
}, 14 * DAY);

async function pickModel(maps) {
  const when = new Map(maps.map(m => [m.id, m.t])), by = new Map();
  for (const r of await topStats(maps)) if (when.has(r[1])) (by.get(r[0]) ?? by.set(r[0], []).get(r[0])).push(r);
  const logs = [...by.values()].map(l => l.sort((x, y) => y[1] - x[1]));
  return fitProps([[2, 'kills'], [3, 'assists']].flatMap(([col, key]) => logs.map(l => ({ lines: PICK_LINES[key], log: l.map(r => ({ t: when.get(r[1]), v: r[col] })) }))), { testDays: 45 });
}

function picksFor(id, side, maps, rows, model) {
  const info = new Map(mapsOf(maps, id).slice(0, 20).map((m, i) => [m.id, { i, radiant: m.r === id }])), by = new Map();
  for (const r of rows) if (info.has(r.match_id) && (r.player_slot < 128) === info.get(r.match_id).radiant) (by.get(r.account_id) ?? by.set(r.account_id, []).get(r.account_id)).push(r);
  return [...by.values()].flatMap(list => {
    list.sort((x, y) => info.get(x.match_id).i - info.get(y.match_id).i);
    if (info.get(list[0].match_id).i > 0 || !list[0].name) return []; // must have played the latest map
    return Object.entries(PICK_LINES).flatMap(([key, lines]) => {
      const c = model.pick(list.map(r => r[key]), lines);
      return c ? [{ ...c, side, who: list[0].name.trim(), text: `${c.line}+ ${key} in map 1`, main: key === 'kills' }] : [];
    });
  });
}

async function trendsFor(id, maps, rows) {
  const mine = mapsOf(maps, id).slice(0, 20), out = [];
  if (mine.length < 5) return out;
  const order = new Map(mine.map((m, i) => [m.id, i])), side = new Map(mine.map(m => [m.id, m.r === id]));
  const by = new Map();
  for (const r of rows) {
    if (!order.has(r.match_id) || (r.player_slot < 128) !== side.get(r.match_id)) continue;
    (by.get(r.account_id) ?? by.set(r.account_id, []).get(r.account_id)).push(r);
  }
  for (const list of by.values()) {
    list.sort((x, y) => order.get(x.match_id) - order.get(y.match_id));
    if (order.get(list[0].match_id) > 2 || !list[0].name) continue; // not in the current lineup
    for (const [key, lines] of [['kills', range(3, 15)], ['assists', range(6, 25)]]) {
      const tr = findTrend(list.map(r => r[key]), lines);
      if (tr) out.push({ who: list[0].name.trim(), line: `${tr.at}+ ${key} per map`, ...tr });
    }
  }
  out.sort((x, y) => y.score - x.score).splice(5);
  const won = yesNoTrend(mine.map(m => (m.r === id) === !!m.win), { minGames: 8 });
  if (won) out.unshift({ who: 'Team', line: 'won the map', ...won });
  const kills = findTrend(mine.map(m => m.kills), range(40, 80, 5), { minRate: 0.75, closeness: 0.82 });
  if (kills) out.push({ who: 'Team', line: `maps with ${kills.at}+ total kills`, ...kills });
  const long = findTrend(mine.map(m => Math.round(m.dur / 60)), range(30, 50, 5), { minRate: 0.75, closeness: 0.82 });
  if (long) out.push({ who: 'Team', line: `maps lasting ${long.at}+ minutes`, ...long });
  return out;
}

export async function build(emit) {
  const [maps, names] = [await loadMaps(), await teamNames()];
  const series = toSeries(maps), now = Date.now();
  const { ratings, settings, accuracy, adjust } = fitElo(series, combos({ k: [24, 36, 48, 64], scale: [0.5, 0.7, 0.85, 1, 1.15], doubt: [0, 10, 20, 40] }), {
    tune: g => TOP.test(g.league) && g.t > now - 240 * DAY && g.t < now - 90 * DAY,
    test: g => TOP.test(g.league) && g.t >= now - 90 * DAY,
  });

  const lastSeen = new Map();
  for (const m of maps) { lastSeen.set(m.r, m.t); lastSeen.set(m.d, m.t); }
  const idFor = name => names.filter(t => teamKey(t.name ?? '') === teamKey(name)).sort((x, y) => (lastSeen.get(y.team_id) ?? 0) - (lastSeen.get(x.team_id) ?? 0))[0];

  const top = await topTournaments('dota2', 'Tier_1_Tournaments');
  const cards = (await schedule('dota2')).filter(c => bothKnown(c) && stillOn(c) && isWithin(c.href, top));
  const matches = [], jobs = [];
  for (const c of cards) {
    const [A, B] = c.names.map(idFor);
    const m = { id: `dota-${c.start}-${c.names.map(teamKey).join('-')}`, game: 'dota2', event: c.event, start: c.start, live: c.start < now, detail: null, bo: c.bo, score: c.start < now ? c.score : null,
      a: { name: c.names[0], logo: A?.logo_url }, b: { name: c.names[1], logo: B?.logo_url }, pA: null, reasons: [], warnings: [], trends: { a: [], b: [] }, trendsReady: true };
    matches.push(m);
    if (!A || !B || series.filter(g => [g.a, g.b].includes(A.team_id)).length < 5 || series.filter(g => [g.a, g.b].includes(B.team_id)).length < 5) { m.warnings.push('Not enough past matches for a fair prediction'); continue; }
    const a = A.team_id, b = B.team_id;
    m.pA = convertBestOf(adjust(expected(((ratings.get(a) ?? 1500) - (ratings.get(b) ?? 1500)) * ratings.trust(a, b), settings.scale)), c.bo);
    m.reasons = commonReasons({ a, b, nameA: c.names[0], nameB: c.names[1], games: series, ratings, h2hDays: 180 });
    m.trendsReady = false;
    jobs.push({ m, a, b });
  }
  emit({ matches, accuracy });
  const model = jobs.length ? await pickModel(maps).catch(e => (console.warn('  dota picks:', e.message), null)) : null;
  if (model) accuracy.props = model.tested;
  for (const { m, a, b } of jobs) {
    try {
      const ids = [...new Set([...mapsOf(maps, a).slice(0, 20), ...mapsOf(maps, b).slice(0, 20)].map(x => x.id))].sort((x, y) => y - x);
      const rows = await players(a, b, ids);
      m.trends = { a: await trendsFor(a, maps, rows), b: await trendsFor(b, maps, rows) };
      if (model) m.picks = [...picksFor(a, 'a', maps, rows, model), ...picksFor(b, 'b', maps, rows, model)];
    } catch (e) { console.warn('  dota trends:', e.message); }
    m.trendsReady = true;
  }
  emit({ matches, accuracy });
}
