// League of Legends: games, game lengths and schedule from Leaguepedia (CC BY-SA 3.0).
// Only the top leagues and international events are shown.
import { cached, download, readStore, writeStore, fitElo, combos, expected, convertBestOf, commonReasons, yesNoTrend, findTrend, range, MIN, HOUR, DAY } from './core.js';
import { seriesPicks, testSeries, fitLength, finalPicks } from './markets.js';

const TOP = ['LoL Champions Korea', 'Tencent LoL Pro League', 'LoL EMEA Championship', 'League of Legends Championship Series', 'League of Legends Championship of The Americas', 'League of Legends Championship of The Americas North', 'League of Legends Championship of The Americas South', 'League of Legends Championship Pacific', 'Circuit Brazilian League of Legends', 'World Championship', 'Mid-Season Invitational', 'First Stand'];
const inTop = `T.League IN (${TOP.map(x => `"${x}"`).join(',')}) AND T.IsQualifier="0"`;

async function cargo(params) {
  const url = 'https://lol.fandom.com/api.php?' + new URLSearchParams({ action: 'cargoquery', format: 'json', limit: '500', ...params });
  for (let attempt = 0; ; attempt++) {
    const j = JSON.parse(await download(url, 'leaguepedia'));
    if (!j.error) return j.cargoquery.map(r => r.title);
    // Leaguepedia asks anonymous visitors to slow down now and then: wait and ask again.
    if (!/rate ?limit/i.test(j.error.info ?? j.error.code) || attempt >= 3) throw new Error('Leaguepedia: ' + (j.error.info ?? j.error.code));
    await new Promise(r => setTimeout(r, 45_000 * (attempt + 1)));
  }
}
const utc = s => Date.parse(s.replace(' ', 'T') + 'Z');

// Every game at the top leagues over the past year; later runs only fetch new ones.
async function loadGames() {
  const store = readStore('keep-lol-games') ?? { at: 0, games: [] };
  if (Date.now() - store.at > 20 * MIN) {
    const from = store.games.length ? new Date(store.games.at(-1).t - 3 * DAY) : new Date(Date.now() - 400 * DAY);
    const byKey = new Map(store.games.map(g => [g.key, g]));
    for (let offset = 0; offset < 20_000; offset += 500) {
      const rows = await cargo({
        tables: 'ScoreboardGames=SG,Tournaments=T', join_on: 'SG.OverviewPage=T.OverviewPage',
        fields: 'SG.GameId=key,SG.MatchId=match,SG.Team1=a,SG.Team2=b,SG.WinTeam=winner,SG.DateTime_UTC=t,SG.Gamelength_Number=len,T.Name=event',
        where: `${inTop} AND SG.DateTime_UTC >= "${from.toISOString().slice(0, 19).replace('T', ' ')}"`, order_by: 'SG.DateTime_UTC', offset: String(offset),
      });
      for (const r of rows) if (r.a && r.b && r.winner) byKey.set(r.key, { key: r.key, match: r.match, a: r.a, b: r.b, win: +(r.winner === r.a), t: utc(r.t), len: +r.len || null, event: r.event });
      if (rows.length < 500) break;
    }
    store.games = [...byKey.values()].filter(g => g.t > Date.now() - 400 * DAY).sort((x, y) => x.t - y.t);
    store.at = Date.now();
    writeStore('keep-lol-games', store);
  }
  return store.games;
}

function toSeries(games) {
  const by = new Map();
  for (const g of games) {
    const s = by.get(g.match) ?? by.set(g.match, { t: g.t, a: g.a, b: g.b, w: 0, l: 0, event: g.event }).get(g.match);
    if ((g.win ? g.a : g.b) === s.a) s.w++; else s.l++;
  }
  return [...by.values()].filter(s => s.w !== s.l).map(s => ({ ...s, win: +(s.w > s.l), bo: 2 * Math.max(s.w, s.l) - 1 })).sort((x, y) => x.t - y.t);
}

const upcoming = () => cached('lol-schedule', 50 * MIN, () => cargo({
  tables: 'MatchSchedule=MS,Tournaments=T', join_on: 'MS.OverviewPage=T.OverviewPage',
  fields: 'MS.MatchId=id,MS.Team1=a,MS.Team2=b,MS.DateTime_UTC=t,MS.BestOf=bo,MS.Winner=winner,MS.Team1Score=sa,MS.Team2Score=sb,T.Name=event',
  where: `${inTop} AND MS.DateTime_UTC >= "${new Date(Date.now() - 7 * HOUR).toISOString().slice(0, 19).replace('T', ' ')}" AND MS.DateTime_UTC <= "${new Date(Date.now() + 10 * DAY).toISOString().slice(0, 19).replace('T', ' ')}"`,
  order_by: 'MS.DateTime_UTC',
}), 6 * HOUR);

function trendsFor(team, games) {
  const mine = games.filter(g => g.a === team || g.b === team).slice(-20).reverse(), out = [];
  if (mine.length < 5) return out;
  const won = yesNoTrend(mine.map(g => (g.a === team) === !!g.win), { minGames: 8 });
  if (won) out.push({ who: 'Team', line: 'won the game', ...won });
  const long = findTrend(mine.filter(g => g.len).map(g => Math.round(g.len)), range(25, 40), { minRate: 0.75, closeness: 0.85 });
  if (long) out.push({ who: 'Team', line: `games lasting ${long.at}+ minutes`, ...long });
  return out;
}

// Team logos from Leaguepedia's team pages, asked once per team and kept.
async function logos(names) {
  const known = readStore('keep-lol-logos')?.value ?? {}, missing = [...new Set(names)].filter(n => !(n in known));
  for (let i = 0; i < missing.length; i += 40) {
    const some = missing.slice(i, i + 40);
    try {
      for (const r of await cargo({ tables: 'Teams', fields: 'Name=name,Image=image', where: `Name IN (${some.map(n => `"${n.replace(/"/g, '')}"`).join(',')})` })) if (r.image) known[r.name] = `https://lol.fandom.com/wiki/Special:FilePath/${encodeURIComponent(r.image.replace(/ /g, '_'))}`;
      for (const n of some) known[n] ??= '';
    } catch (e) { console.warn('  lol logos:', e.message); }
  }
  if (missing.length) writeStore('keep-lol-logos', { at: Date.now(), value: known });
  return n => known[n] || null;
}

export async function build(emit) {
  const games = await loadGames(), series = toSeries(games), now = Date.now();
  if (series.length < 200) throw new Error('Leaguepedia returned too few games');
  const cut = now - 120 * DAY;
  const { ratings, settings, accuracy, adjust, tested } = fitElo(series, combos({ k: [24, 36, 48, 64], scale: [0.5, 0.7, 0.85, 1, 1.15], doubt: [0, 10, 20] }), {
    tune: g => g.t > now - 330 * DAY && g.t < cut, test: g => g.t >= cut,
  });
  const length = fitLength(games.filter(g => g.len).map(g => ({ t: g.t, a: g.a, b: g.b, len: g.len })), { test: g => g.t >= cut });
  accuracy.picks = { ...testSeries(tested.map(r => ({ p: convertBestOf(r.adj, r.g.bo), bo: r.g.bo, w: r.g.w, l: r.g.l }))), ...(length ? { length: length.tested } : {}) };

  const count = team => series.filter(s => s.a === team || s.b === team).length;
  const next = await upcoming(), logo = await logos(next.flatMap(r => [r.a, r.b]).filter(n => n && !/TBD/i.test(n)));
  const matches = next.filter(r => r.a && r.b && !/TBD/i.test(r.a + r.b) && !r.winner).map(r => {
    const start = utc(r.t), bo = +r.bo || null;
    const m = { id: 'lol-' + r.id, game: 'lol', event: r.event, start, live: start < now, detail: null, bo, score: start < now && r.sa !== '' ? [+r.sa, +r.sb] : null,
      a: { name: r.a, logo: logo(r.a) }, b: { name: r.b, logo: logo(r.b) }, pA: null, reasons: [], warnings: [], trends: { a: trendsFor(r.a, games), b: trendsFor(r.b, games) }, trendsReady: true, picks: [] };
    if (count(r.a) < 5 || count(r.b) < 5) { m.warnings.push('Not enough past matches for a fair prediction'); return m; }
    m.pA = convertBestOf(adjust(expected(((ratings.get(r.a) ?? 1500) - (ratings.get(r.b) ?? 1500)) * ratings.trust(r.a, r.b), settings.scale)), bo);
    m.reasons = commonReasons({ a: r.a, b: r.b, nameA: r.a, nameB: r.b, games: series, ratings, h2hDays: 200 });
    m.picks = finalPicks([...seriesPicks(m.pA, bo, [r.a, r.b]), ...(length ? length.picks(r.a, r.b) : [])], accuracy.picks);
    return m;
  });
  emit({ matches, accuracy });
}
