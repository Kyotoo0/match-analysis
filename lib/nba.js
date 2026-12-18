// NBA: ESPN's public feeds.
import { cached, download, fitElo, combos, expected, commonReasons, teamGames, wins, findTrend, range, mapLimit, runElo, MIN, HOUR, DAY } from './core.js';
import { fitProps, EXPERT } from './props.js';
import { fitPoints, testWinners, finalPicks, seriesPicks } from './markets.js';
import { fitBuilder } from './betbuild.js';

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const getJson = async url => JSON.parse(await download(url, 'espn'));
const ym = d => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
const logit = p => Math.log(p / (1 - p));
const sigmoid = x => 1 / (1 + Math.exp(-x));

function slim(json) {
  const teams = {}, games = [];
  for (const e of json.events ?? []) {
    const c = e.competitions[0];
    const home = c.competitors.find(x => x.homeAway === 'home'), away = c.competitors.find(x => x.homeAway === 'away');
    for (const x of [home, away]) teams[x.team.id] = { id: x.team.id, name: x.team.shortDisplayName, full: x.team.displayName, abbr: x.team.abbreviation, logo: x.team.logo, record: x.records?.find(r => r.type === 'total')?.summary ?? x.records?.[0]?.summary ?? '' };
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
    for (const [id, t] of Object.entries(p.teams)) teams[id] = { ...teams[id], ...t };
    for (const g of p.games) if (!seen.has(g.id)) { seen.add(g.id); games.push(g); }
  }
  games.sort((x, y) => x.t - y.t);
  return { teams, games };
}

// Each team's place in its conference: { teamId: { conf: 'East', seed: 3 } }.
const standings = () => cached('nba-standings', 3 * HOUR, async () => {
  const out = {};
  for (const c of (await getJson('https://site.api.espn.com/apis/v2/sports/basketball/nba/standings')).children ?? []) {
    for (const e of c.standings?.entries ?? []) out[e.team.id] = { conf: /east/i.test(c.name) ? 'East' : 'West', seed: e.stats.find(s => s.name === 'playoffSeed')?.value ?? null };
  }
  return out;
});

const injuries = () => cached('nba-injuries', 30 * MIN, async () => {
  const out = {};
  for (const t of (await getJson(`${SITE}/injuries`)).injuries) out[t.displayName] = t.injuries.map(i => ({ name: i.athlete.displayName, status: i.status }));
  return out;
});

const posOf = (x = '') => /^C/.test(x) ? 'C' : /^(PG|SG|G)/.test(x) ? 'G' : 'F';
// Today's roster of one team, so traded players move with the trade.
const roster = id => cached(`nba-roster-${id}`, 6 * HOUR, async () => (await getJson(`${SITE}/teams/${id}/roster`)).athletes.map(a => ({
  id: String(a.id), name: a.displayName, pos: posOf(a.position?.abbreviation), jersey: a.jersey ?? '', face: a.headshot?.href ?? null,
  hurt: a.injuries?.[0]?.status ?? null,
})));

// Every player's line in one finished game.
const boxScore = id => cached(`keep-nba-box3-${id}`, 400 * DAY, async () => {
  const out = {};
  for (const t of (await getJson(`${SITE}/summary?event=${id}`)).boxscore?.players ?? []) {
    const s = t.statistics?.[0];
    if (!s) continue;
    const col = n => (s.names ?? s.labels ?? []).indexOf(n), [iM, iP, iR, iA, i3] = ['MIN', 'PTS', 'REB', 'AST', '3PT'].map(col);
    out[t.team.id] = s.athletes.filter(a => !a.didNotPlay && a.stats?.length && +a.stats[iM] > 0).map(a => ({
      id: String(a.athlete.id), name: a.athlete.displayName, pos: posOf(a.athlete.position?.abbreviation),
      min: +a.stats[iM], pts: +a.stats[iP], reb: +a.stats[iR], ast: +a.stats[iA], tpm: parseInt(a.stats[i3], 10) || 0,
    }));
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
const PICK_LINES = { pts: range(6, 45), reb: range(3, 18), ast: range(2, 15), tpm: range(1, 8) };
const LABEL = Object.fromEntries(STATS.map(([k, label]) => [k, label]));

// ---------- missing players ----------
// What a player usually adds, in one number: points plus some rebounds and assists.
const worth = r => r.pts + 0.5 * r.reb + 0.7 * r.ast;
// A team's regulars before a time: in at least 5 of its last 10 games, 18+ minutes on average.
function regulars(teamLog, before) {
  const by = new Map();
  for (const g of teamLog.filter(g => g.t < before).slice(-10)) for (const r of g.rows) (by.get(r.id) ?? by.set(r.id, []).get(r.id)).push(r);
  const out = new Map();
  for (const [id, list] of by) {
    const min = mean(list.map(r => r.min));
    if (list.length >= 5 && min >= 18) out.set(id, { name: list[0].name, value: mean(list.map(worth)), min });
  }
  return out;
}
const weight = (value, e) => (value / 20) ** e; // a 20-a-night player counts as 1

// Learns how much missing regulars lower a team's chance, from games where
// regulars sat out: tuned on last season, checked on this one.
function fitMissing(tune, test) {
  if (tune.length < 300 || test.length < 50) return null;
  const prob = (r, c, e) => sigmoid(logit(r.p) + c * (r.missB(e) - r.missA(e)));
  const loss = (list, c, e) => mean(list.map(r => { const p = prob(r, c, e); return -Math.log(r.win ? p : 1 - p); }));
  let best = { c: 0, e: 1, loss: loss(tune, 0, 1) };
  for (const e of [1, 1.5]) for (let c = 0.05; c <= 0.81; c += 0.05) { const l = loss(tune, c, e); if (l < best.loss) best = { c, e, loss: l }; }
  const right = (list, c, e) => Math.round(100 * mean(list.map(r => +((prob(r, c, e) >= 0.5) === !!r.win))));
  // Use the tuned size if it also helps on this season; if not, try half of it.
  const c = [best.c, best.c / 2].find(c => c > 0 && loss(test, c, best.e) < loss(test, 0, 1)) ?? 0;
  return { c, e: best.e, tested: { n: test.length, before: right(test, 0, 1), after: right(test, c, best.e), used: c > 0 } };
}

const TUNE = { k: [10, 14, 18, 24], scale: [0.6, 0.7, 0.85, 1, 1.15], home: [35, 50, 65], carry: [0.6, 0.75] };
const STATUS = s => /^out$/i.test(s) ? 1 : /doubtful/i.test(s) ? 0.75 : /questionable/i.test(s) ? 0.4 : /day-to-day/i.test(s) ? 0.3 : 0;

export async function build(emit) {
  const { teams, games } = await loadGames();
  const isTeam = id => teams[id] && +id <= 30;
  const played = games.filter(g => g.done && g.type !== 1 && g.hs !== g.as && isTeam(g.home) && isTeam(g.away))
    .map(g => ({ id: g.id, t: g.t, a: g.home, b: g.away, win: +(g.hs > g.as), home: !g.neutral, margin: Math.abs(g.hs - g.as), season: g.season, total: g.hs + g.as, sa: g.hs, sb: g.as }));
  const season = Math.max(...played.map(g => g.season));
  const { ratings, settings, accuracy, adjust, tested } = fitElo(played, combos(TUNE), { tune: g => g.season === season - 1, test: g => g.season === season });
  const points = fitPoints(played, settings, adjust, { test: g => g.season === season });
  accuracy.picks = { ...testWinners(tested), ...(points?.tested ?? {}) };
  const thisSeason = played.filter(g => g.season === season);
  const teamIds = [...new Set(played.flatMap(g => [g.a, g.b]))];

  // Box scores of this season and last: who played, and what they did.
  const pre = new Map();
  runElo(played, settings, (g, p) => pre.set(g, adjust(p)));
  async function readSeason(list) {
    const boxes = await mapLimit(list, 6, g => boxScore(g.id).catch(() => null));
    const teamLog = new Map(teamIds.map(id => [id, []])), lines = [], seasonOf = new Map(), missRows = [];
    list.forEach((g, i) => {
      const b = boxes[i];
      if (!b?.[g.a]?.length || !b?.[g.b]?.length) return;
      const la = teamLog.get(g.a), lb = teamLog.get(g.b);
      // Regulars who did not play this game.
      if (la.length >= 8 && lb.length >= 8) {
        const gone = (log, rows) => { const here = new Set(rows.map(r => r.id)); return [...regulars(log, g.t)].filter(([id]) => !here.has(id)).map(([, r]) => r.value); };
        const A = gone(la, b[g.a]), B = gone(lb, b[g.b]);
        missRows.push({ p: pre.get(g), win: g.win, missA: e => A.reduce((s, v) => s + weight(v, e), 0), missB: e => B.reduce((s, v) => s + weight(v, e), 0) });
      }
      for (const [team, opp] of [[g.a, g.b], [g.b, g.a]]) {
        teamLog.get(team).push({ t: g.t, id: g.id, rows: b[team] });
        for (const r of b[team]) {
          lines.push({ t: g.t, gid: g.id, pid: r.id, name: r.name, team, opp, pos: r.pos, min: r.min, pts: r.pts, reb: r.reb, ast: r.ast, tpm: r.tpm });
          (seasonOf.get(r.id) ?? seasonOf.set(r.id, []).get(r.id)).push({ ...r, team, t: g.t });
        }
      }
    });
    return { teamLog, lines, seasonOf, missRows };
  }
  const lastSeason = await readSeason(played.filter(g => g.season === season - 1));
  const { teamLog, lines, seasonOf, missRows } = await readSeason(thisSeason);

  // How much missing regulars matter.
  const missing = fitMissing(lastSeason.missRows, missRows);
  if (missing) accuracy.injuries = missing.tested;

  const rosters = Object.fromEntries(await mapLimit(teamIds, 6, async id => [id, await roster(id).catch(() => null)]));
  const hurtAll = await injuries().catch(() => ({}));
  const seeds = await standings().catch(() => ({}));
  const seedText = id => seeds[id]?.seed ? `${seeds[id].conf} #${seeds[id].seed}` : '';
  const statusOf = (teamId, name) => (hurtAll[teams[teamId].full] ?? []).find(i => i.name === name)?.status ?? '';

  // Who a team is missing (or has added) compared with its recent games.
  function changes(teamId, at) {
    const regs = regulars(teamLog.get(teamId), at), now = rosters[teamId], onRoster = new Set((now ?? []).map(p => p.id));
    const out = [];
    for (const [id, r] of regs) {
      if (now && !onRoster.has(id)) out.push({ ...r, share: 1, why: 'traded' });
      else { const st = statusOf(teamId, r.name), s = STATUS(st); if (s) out.push({ ...r, share: s, why: st.toLowerCase() }); }
    }
    // Players who just arrived in a trade: a regular elsewhere, not yet here.
    for (const p of now ?? []) {
      if (regs.has(p.id)) continue;
      const log = (seasonOf.get(p.id) ?? []).slice(-10);
      if (log.length >= 5 && log.at(-1).team !== teamId && mean(log.map(r => r.min)) >= 18 && !STATUS(statusOf(teamId, p.name))) out.push({ name: p.name, value: mean(log.map(worth)), share: -1, why: 'new' });
    }
    return out;
  }

  const now = Date.now();
  const next = games.filter(g => !g.done && g.state !== 'post' && g.t > now - 6 * HOUR && g.t < now + 2.5 * DAY && isTeam(g.home) && isTeam(g.away));

  const matches = next.map(g => {
    const H = teams[g.home], A = teams[g.away];
    let pH = adjust(expected((ratings.get(g.home) ?? 1500) - (ratings.get(g.away) ?? 1500) + (g.neutral ? 0 : settings.home), settings.scale));
    const reasons = commonReasons({ a: g.home, b: g.away, nameA: H.name, nameB: A.name, games: played, ratings });
    const ch = { a: changes(g.home, g.t), b: changes(g.away, g.t) };
    if (missing?.c) {
      const sum = list => list.reduce((s, r) => s + r.share * weight(r.value, missing.e), 0);
      pH = sigmoid(logit(pH) + missing.c * (sum(ch.b) - sum(ch.a)));
    }
    for (const [side, T] of [['a', H], ['b', A]]) {
      const lost = ch[side].filter(r => r.share >= 0.75 && r.value >= 12).sort((x, y) => y.value - x.value);
      if (lost.length) reasons.unshift({ side: side === 'a' ? 'b' : 'a', text: `${T.name} without ${lost.map(r => `${r.name}${r.why === 'traded' ? ' (traded)' : ''}`).join(', ')}, which lowers their chance` });
      const added = ch[side].filter(r => r.share < 0);
      if (added.length) reasons.push({ side, text: `${T.name} added ${added.map(r => r.name).join(', ')} in a trade` });
    }
    const hh = teamGames(thisSeason, g.home).filter(x => x.atHome), aa = teamGames(thisSeason, g.away).filter(x => !x.atHome);
    if (!g.neutral && hh.length >= 3 && aa.length >= 3) {
      const hw = wins(hh), aw = wins(aa);
      reasons.push({ side: hw / hh.length >= aw / aa.length ? 'a' : 'b', text: `${H.name} are ${hw}-${hh.length - hw} at home, ${A.name} are ${aw}-${aa.length - aw} away` });
    }
    const tired = id => { const l = teamGames(played, id)[0]; return l && g.t - l.t < 30 * HOUR; };
    const warnings = [];
    for (const [id, T] of [[g.home, H], [g.away, A]]) if (tired(id)) warnings.push(`${T.name} also played the day before, so they may be tired`);
    for (const T of [H, A]) {
      const names = s => (hurtAll[T.full] ?? []).filter(i => s.test(i.status)).map(i => i.name);
      const o = names(/^out$/i), q = names(/day-to-day|questionable|doubtful/i);
      if (o.length) warnings.push(`${T.name} out: ${o.join(', ')}`);
      if (q.length) warnings.push(`${T.name} might miss: ${q.join(', ')}`);
    }
    return {
      id: 'nba-' + g.id, game: 'nba', event: 'NBA', start: g.t, live: g.state === 'in', detail: g.state === 'in' ? g.detail : null, bo: null,
      score: g.state === 'in' ? [g.hs, g.as] : null,
      a: { name: H.name, short: H.abbr, logo: H.logo, record: H.record, seed: seedText(g.home), tag: 'Home', team: g.home }, b: { name: A.name, short: A.abbr, logo: A.logo, record: A.record, seed: seedText(g.away), tag: 'Away', team: g.away },
      pA: pH, reasons, warnings, trends: { a: [], b: [] }, trendsReady: false, builder: [],
      picks: finalPicks([...seriesPicks(pH, null, [H.name, A.name]), ...(points ? points.picks(g.home, g.away, pH, [H.name, A.name]) : [])], accuracy.picks),
    };
  });

  // Team pages: today's roster with this season's averages.
  const teamPages = Object.fromEntries(teamIds.map(id => {
    const T = teams[id];
    const players = (rosters[id] ?? []).map(p => {
      const log = seasonOf.get(p.id) ?? [], avg = k => +mean(log.map(r => r[k])).toFixed(1);
      return { id: p.id, name: p.name, pos: p.pos, jersey: p.jersey, face: p.face, hurt: statusOf(id, p.name) || p.hurt || null, gp: log.length, min: avg('min'), pts: avg('pts'), reb: avg('reb'), ast: avg('ast'), tpm: avg('tpm') };
    }).sort((x, y) => y.min - x.min || y.gp - x.gp);
    return [id, { id, name: T.name, full: T.full, abbr: T.abbr, logo: T.logo, record: T.record, seed: seedText(id), players }];
  }));
  // This season's games, played and still to come, for the team pages.
  const schedule = games.filter(g => g.season === season && g.type !== 1 && isTeam(g.home) && isTeam(g.away))
    .map(g => ({ id: g.id, t: g.t, h: g.home, a: g.away, ...(g.done ? { hs: g.hs, as: g.as } : {}) }));
  emit({ matches, accuracy, teams: teamPages, schedule });

  // Player trends and picks, from current rosters only.
  const players = new Map(), perMatch = [];
  await mapLimit(next, 2, async (g, i) => {
    const m = matches[i];
    perMatch[i] = {};
    for (const [side, id] of [['a', g.home], ['b', g.away]]) {
      const last = teamGames(played, id)[0];
      const list = (rosters[id] ?? []).map(p => ({ ...p, recent: (seasonOf.get(p.id) ?? []).slice(-10) }))
        .filter(p => p.recent.length >= 3 && !/^out$/i.test(statusOf(id, p.name)))
        .sort((x, y) => mean(y.recent.map(r => r.min)) - mean(x.recent.map(r => r.min))).slice(0, 8);
      const logs = last ? await mapLimit(list, 4, p => gamelog(p.id, last.id).catch(() => null)) : [];
      const trends = [];
      list.forEach((p, k) => {
        if (!logs[k]) return;
        for (const [key, label, lines] of STATS) {
          const tr = findTrend(logs[k].map(r => r[key]), lines);
          if (tr) trends.push({ who: p.name, line: `${tr.at}+ ${label}`, ...tr, score: tr.score * (key === 'pts' ? 1.15 : 1) + Math.min(0.15, tr.avg / 200) });
        }
      });
      m.trends[side] = trends.sort((x, y) => y.score - x.score).slice(0, 6);
      perMatch[i][side] = list.map((p, k) => ({ id: p.id, name: p.name, log: logs[k] })).filter(p => p.log);
      for (const p of perMatch[i][side]) players.set(p.id, p.log);
    }
    m.trendsReady = true;
  });

  const series = Object.entries(PICK_LINES).flatMap(([key, lines]) => [...players.values()].map(log => ({ lines, log: log.map(r => ({ t: r.t, v: r[key] })) })));
  const model = fitProps(series, { minP: 0.75 });
  accuracy.props = model.tested;
  if (model.tested.n >= 50) accuracy.picks.player = { n: model.tested.n, right: model.tested.right, pct: model.tested.pct };
  const cap = p => Math.min(p, (model.tested.pct ?? 0) / 100);
  next.forEach((g, i) => {
    if (!accuracy.picks.player || accuracy.picks.player.pct < 70) return;
    matches[i].picks.push(...[['a', g.home], ['b', g.away]].flatMap(([side, id]) =>
      (perMatch[i]?.[side] ?? []).filter(p => !statusOf(id, p.name)).flatMap(p => Object.entries(PICK_LINES).flatMap(([key, lines]) => {
        const c = model.pick(p.log.map(r => r[key]), lines);
        return c ? [{ ...c, kind: 'player', p: cap(c.p), est: c.p, side, who: p.name, text: `${p.name} ${c.line}+ ${LABEL[key]}`, note: `${c.hits} of last ${c.n} games, average ${c.avg}`, main: key === 'pts' }] : [];
      }))));
  });

  // Expert picks: lines near a steady player's average. Riskier, but they pay more.
  const sharp = fitProps(series, { minP: EXPERT.minP, expert: true });
  accuracy.expert = sharp.tested;
  if (sharp.tested.n >= 50 && sharp.tested.pct >= 55) next.forEach((g, i) => {
    const pcap = p => Math.min(p, sharp.tested.pct / 100);
    matches[i].expert = [['a', g.home], ['b', g.away]].flatMap(([side, id]) =>
      (perMatch[i]?.[side] ?? []).filter(p => !statusOf(id, p.name)).flatMap(p => Object.entries(PICK_LINES).flatMap(([key, lines]) => {
        const c = sharp.pick(p.log.map(r => r[key]), lines);
        return c ? [{ kind: 'expert', line: c.line, p: +pcap(c.p).toFixed(3), est: +c.p.toFixed(3), side, who: p.name, stat: key, text: `${p.name} ${c.line}+ ${LABEL[key]}`, note: `${c.hits} of last ${c.n} games, average ${c.avg}` }] : [];
      }))).sort((x, y) => y.p - x.p || (y.stat === 'pts') - (x.stat === 'pts') || y.line - x.line).slice(0, 12);
  });

  // Bet builders: player overs and unders where the matchup leans.
  const builder = fitBuilder(lines);
  if (builder) {
    accuracy.builder = builder.tested;
    const legRate = builder.tested.legs.pct ?? 0;
    if (builder.tested.legs.n >= 100 && legRate >= 65) next.forEach((g, i) => {
      const side = (id, s, opp) => (rosters[id] ?? []).filter(p => !statusOf(id, p.name)).map(p => ({ pid: p.id, name: p.name, pos: p.pos, side: s, team: id, opp }));
      const legs = builder.build([...side(g.home, 'a', g.away), ...side(g.away, 'b', g.home)], { a: teams[g.away].name, b: teams[g.home].name });
      matches[i].builder = legs.map(l => ({ ...l, p: +Math.min(l.p, legRate / 100).toFixed(3) }));
    });
  }
  emit({ matches, accuracy, teams: teamPages, schedule });
}
