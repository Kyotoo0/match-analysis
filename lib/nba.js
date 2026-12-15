// NBA: ESPN's public feeds.
import { cached, download, fitElo, combos, expected, commonReasons, teamGames, wins, findTrend, range, mapLimit, MIN, HOUR, DAY } from './core.js';
import { fitProps } from './props.js';
import { fitPoints, testWinners, finalPicks, seriesPicks } from './markets.js';

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const getJson = async url => JSON.parse(await download(url, 'espn'));
const ym = d => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

function slim(json) {
  const teams = {}, games = [];
  for (const e of json.events ?? []) {
    const c = e.competitions[0];
    const home = c.competitors.find(x => x.homeAway === 'home'), away = c.competitors.find(x => x.homeAway === 'away');
    for (const x of [home, away]) teams[x.team.id] = { id: x.team.id, name: x.team.shortDisplayName, full: x.team.displayName, logo: x.team.logo, record: x.records?.find(r => r.type === 'total')?.summary ?? x.records?.[0]?.summary ?? '' };
    games.push({ id: e.id, t: Date.parse(e.date), season: e.season.year, type: e.season.type, home: home.team.id, away: away.team.id, hs: +home.score, as: +away.score, state: c.status.type.state, done: !!c.status.type.completed, detail: c.status.type.shortDetail, neutral: !!c.neutralSite });
  }
  return { teams, games };
}
const month = (key, ttl) => cached(`${ttl > 30 * DAY ? 'keep-' : ''}nba-month-${key}`, ttl, async () => slim(await getJson(`${SITE}/scoreboard?dates=${key}&limit=500`)));

async function loadGames() {
  const now = new Date(), months = [];
  for (let i = 27; i >= -1; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    if (d.getUTCMonth() >= 6 && d.getUTCMonth() <= 8) continue; // summer break
    months.push([ym(d), i]);
  }
  const parts = await mapLimit(months, 4, ([key, ago]) => month(key, ago >= 2 ? 3650 * DAY : ago === 1 ? 6 * HOUR : ago === 0 ? 50_000 : 6 * HOUR));
  if (!parts.some(Boolean)) throw new Error('ESPN is not answering');
  const seen = new Set(), teams = {}, games = [];
  for (const p of parts) if (p) {
    Object.assign(teams, p.teams);
    for (const g of p.games) if (!seen.has(g.id)) { seen.add(g.id); games.push(g); }
  }
  games.sort((x, y) => x.t - y.t);
  return { teams, games };
}

const injuries = () => cached('nba-injuries', 30 * MIN, async () => {
  const out = {};
  for (const t of (await getJson(`${SITE}/injuries`)).injuries) out[t.displayName] = t.injuries.map(i => ({ name: i.athlete.displayName, status: i.status }));
  return out;
});

// Minutes played in one finished game, used to find each team's regulars.
const box = id => cached(`nba-box-${id}`, 300 * DAY, async () => {
  const out = {};
  for (const t of (await getJson(`${SITE}/summary?event=${id}`)).boxscore.players ?? []) {
    const s = t.statistics[0], mi = s.names.findIndex(n => n === 'MIN');
    out[t.team.id] = s.athletes.filter(a => !a.didNotPlay && a.stats?.length).map(a => ({ id: a.athlete.id, name: a.athlete.displayName, min: +a.stats[mi] || 0 }));
  }
  return out;
});

// Keyed by the team's last game, so it only downloads again after a new one.
const gamelog = (player, lastGame) => cached(`nba-log-${player}-${lastGame}`, 30 * DAY, async () => {
  const j = await getJson(`https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/${player}/gamelog`);
  const col = n => j.names.indexOf(n);
  const [iM, iP, iR, iA, i3] = [col('minutes'), col('points'), col('totalRebounds'), col('assists'), col('threePointFieldGoalsMade-threePointFieldGoalsAttempted')];
  const rows = [];
  for (const s of j.seasonTypes ?? []) {
    if (/preseason|all-star/i.test(s.displayName)) continue;
    for (const c of s.categories) for (const e of c.events ?? []) {
      const info = j.events[e.eventId];
      if (info) rows.push({ t: Date.parse(info.gameDate), min: +e.stats[iM], pts: +e.stats[iP], reb: +e.stats[iR], ast: +e.stats[iA], tpm: parseInt(e.stats[i3], 10) });
    }
  }
  return rows.filter(r => r.min > 0).sort((x, y) => y.t - x.t);
});

const STATS = [
  ['pts', 'points', range(10, 45, 5)],
  ['reb', 'rebounds', range(5, 18)],
  ['ast', 'assists', range(4, 15)],
  ['tpm', 'three-pointers', range(2, 8)],
];

// Lines used for the best picks.
const PICK_LINES = { pts: range(10, 45, 5), reb: range(5, 18), ast: range(4, 15), tpm: range(2, 8) };
const LABEL = Object.fromEntries(STATS.map(([k, label]) => [k, label]));

async function playerTrends(teamId, played, hurt) {
  const recent = teamGames(played, teamId).slice(0, 2);
  if (!recent.length) return { trends: [], logs: [] };
  const regulars = new Map();
  for (const g of recent) for (const p of (await box(g.id))[teamId] ?? []) if (!regulars.has(p.id) || regulars.get(p.id).min < p.min) regulars.set(p.id, p);
  const out = new Set(hurt.filter(i => i.status === 'Out').map(i => i.name));
  const list = [...regulars.values()].filter(p => !out.has(p.name)).sort((x, y) => y.min - x.min).slice(0, 8);
  const logs = await mapLimit(list, 4, p => gamelog(p.id, recent[0].id));
  const trends = [];
  list.forEach((p, i) => {
    if (!logs[i]) return;
    for (const [key, label, lines] of STATS) {
      const tr = findTrend(logs[i].map(r => r[key]), lines);
      if (!tr) continue;
      // Scoring lines mean the most to people, so they break ties.
      trends.push({ who: p.name, line: `${tr.at}+ ${label}`, ...tr, score: tr.score * (key === 'pts' ? 1.15 : 1) + Math.min(0.15, tr.avg / 200) });
    }
  });
  return { trends: trends.sort((x, y) => y.score - x.score).slice(0, 6), logs: list.map((p, i) => ({ id: p.id, name: p.name, log: logs[i] })).filter(p => p.log) };
}

const TUNE = { k: [10, 14, 18, 24], scale: [0.6, 0.7, 0.85, 1, 1.15], home: [35, 50, 65], carry: [0.6, 0.75] };

export async function build(emit) {
  const { teams, games } = await loadGames();
  const played = games.filter(g => g.done && g.type !== 1 && g.hs !== g.as && teams[g.home] && +g.home <= 30 && +g.away <= 30)
    .map(g => ({ id: g.id, t: g.t, a: g.home, b: g.away, win: +(g.hs > g.as), home: !g.neutral, margin: Math.abs(g.hs - g.as), season: g.season, total: g.hs + g.as, sa: g.hs, sb: g.as }));
  const season = Math.max(...played.map(g => g.season));
  const { ratings, settings, accuracy, adjust, tested } = fitElo(played, combos(TUNE), { tune: g => g.season === season - 1, test: g => g.season === season });
  const points = fitPoints(played, settings, adjust, { test: g => g.season === season });
  accuracy.picks = { ...testWinners(tested), ...(points?.tested ?? {}) };
  const thisSeason = played.filter(g => g.season === season);

  const now = Date.now();
  const next = games.filter(g => !g.done && g.state !== 'post' && g.t > now - 6 * HOUR && g.t < now + 2.5 * DAY && +g.home <= 30 && +g.away <= 30);
  const hurtAll = await injuries().catch(() => ({}));

  const matches = next.map(g => {
    const H = teams[g.home], A = teams[g.away];
    const pH = adjust(expected((ratings.get(g.home) ?? 1500) - (ratings.get(g.away) ?? 1500) + (g.neutral ? 0 : settings.home), settings.scale));
    const reasons = commonReasons({ a: g.home, b: g.away, nameA: H.name, nameB: A.name, games: played, ratings });
    const hh = teamGames(thisSeason, g.home).filter(x => x.atHome), aa = teamGames(thisSeason, g.away).filter(x => !x.atHome);
    if (!g.neutral && hh.length >= 3 && aa.length >= 3) {
      const hw = wins(hh), aw = wins(aa);
      reasons.push({ side: hw / hh.length >= aw / aa.length ? 'a' : 'b', text: `${H.name} are ${hw}-${hh.length - hw} at home, ${A.name} are ${aw}-${aa.length - aw} away` });
    }
    const tired = id => { const l = teamGames(played, id)[0]; return l && g.t - l.t < 30 * HOUR; };
    const warnings = [];
    for (const [side, id, T] of [['b', g.home, H], ['a', g.away, A]]) if (tired(id)) warnings.push(`${T.name} also played the day before, so they may be tired`);
    for (const T of [H, A]) {
      const names = s => (hurtAll[T.full] ?? []).filter(i => s.test(i.status)).map(i => i.name);
      const o = names(/^out$/i), q = names(/day-to-day|questionable|doubtful/i);
      if (o.length) warnings.push(`${T.name} out: ${o.join(', ')}`);
      if (q.length) warnings.push(`${T.name} might miss: ${q.join(', ')}`);
    }
    return {
      id: 'nba-' + g.id, game: 'nba', event: 'NBA', start: g.t, live: g.state === 'in', detail: g.state === 'in' ? g.detail : null, bo: null,
      score: g.state === 'in' ? [g.hs, g.as] : null,
      a: { name: H.name, logo: H.logo, record: H.record, tag: 'Home' }, b: { name: A.name, logo: A.logo, record: A.record, tag: 'Away' },
      pA: pH, reasons, warnings, trends: { a: [], b: [] }, trendsReady: false,
      picks: finalPicks([...seriesPicks(pH, null, [H.name, A.name]), ...(points ? points.picks(g.home, g.away, pH, [H.name, A.name]) : [])], accuracy.picks),
    };
  });
  emit({ matches, accuracy });

  const players = new Map(), perMatch = [];
  await mapLimit(next, 2, async (g, i) => {
    const m = matches[i];
    perMatch[i] = {};
    for (const [side, id] of [['a', g.home], ['b', g.away]]) {
      const r = await playerTrends(id, played, hurtAll[teams[id].full] ?? []);
      m.trends[side] = r.trends;
      perMatch[i][side] = r.logs;
      for (const p of r.logs) players.set(p.id, p.log);
    }
    m.trendsReady = true;
  });

  const series = Object.entries(PICK_LINES).flatMap(([key, lines]) => [...players.values()].map(log => ({ lines, log: log.map(r => ({ t: r.t, v: r[key] })) })));
  const model = fitProps(series, { minP: 0.82 });
  accuracy.props = model.tested;
  if (model.tested.n >= 50) accuracy.picks.player = { n: model.tested.n, right: model.tested.right, pct: model.tested.pct };
  const cap = p => Math.min(p, (model.tested.pct ?? 0) / 100);
  next.forEach((g, i) => {
    if (!accuracy.picks.player || accuracy.picks.player.pct < 78) return;
    matches[i].picks.push(...[['a', g.home], ['b', g.away]].flatMap(([side, id]) => {
      const doubtful = new Set((hurtAll[teams[id].full] ?? []).map(x => x.name));
      return (perMatch[i]?.[side] ?? []).filter(p => !doubtful.has(p.name)).flatMap(p => Object.entries(PICK_LINES).flatMap(([key, lines]) => {
        const c = model.pick(p.log.map(r => r[key]), lines);
        return c ? [{ ...c, kind: 'player', p: cap(c.p), est: c.p, side, who: p.name, text: `${p.name} ${c.line}+ ${LABEL[key]}`, note: `${c.hits} of last ${c.n} games, average ${c.avg}`, main: key === 'pts' }] : [];
      }));
    }));
  });
  emit({ matches, accuracy });
}
