// Match schedules and tournament tiers from Liquipedia's API (CC BY-SA 3.0).
import { cached, download, decode, writeStore, MIN, HOUR, DAY } from './core.js';

const api = (wiki, params) => `https://liquipedia.net/${wiki}/api.php?format=json&${new URLSearchParams(params)}`;

export async function parsePage(wiki, page) {
  const json = JSON.parse(await download(api(wiki, { action: 'parse', prop: 'text', redirects: '1', page }), 'liquipediaParse'));
  if (!json.parse) throw new Error(`Liquipedia has no page ${page}`);
  return json.parse.text['*'].replace(/&#95;/g, '_');
}
export const query = async (wiki, params) => JSON.parse(await download(api(wiki, params), 'liquipedia'));

// Upcoming and live matches for one game.
export function schedule(wiki) {
  return cached(`lp-schedule2-${wiki}`, 9 * MIN, async () => {
    const html = await parsePage(wiki, 'Liquipedia:Matches');
    const upcoming = html.split('data-match-ticker-type="recent"')[0];
    const cards = upcoming.split('<div class="match-ticker-card" ').slice(1).map(card => {
      const names = [...card.matchAll(/<div class="team-name">([^<]*)</g)].map(m => decode(m[1]).trim());
      const link = card.match(/match-ticker-card-tournament-name"[^>]*><a href="([^"#]+)[^>]*>([^<]*)/);
      const scores = [...card.matchAll(/opponent-score[^"]*">([^<]*)</g)].map(m => parseInt(m[1], 10));
      // Each team's logo comes just before its name; prefer the dark-background version.
      const logos = card.split('class="team-name"').slice(0, 2).map(part => {
        const imgs = [...part.matchAll(/<img[^>]+src="([^"]+)"/g)].map(m => m[1]);
        const pick = imgs.findLast(s => /darkmode|allmode/i.test(s)) ?? imgs.at(-1);
        return pick ? 'https://liquipedia.net' + pick : null;
      });
      return {
        start: +card.match(/data-match-timestamp="(\d+)"/)?.[1] * 1000,
        names, href: link?.[1], event: decode(link?.[2] ?? ''),
        bo: +(card.match(/Bo(\d)/)?.[1] ?? 0) || null,
        logos,
        score: scores.length >= 2 && scores.every(Number.isFinite) ? scores.slice(0, 2) : null,
      };
    });
    if (!cards.length) throw new Error('Liquipedia schedule came back empty');
    return cards;
  }, 6 * HOUR);
}

// Liquipedia's own list of top tier tournaments: [{ href, name, dates }]
export function topTournaments(wiki, page) {
  return cached(`lp-top-${wiki}-${page}`, DAY, async () => {
    const html = await parsePage(wiki, page);
    const rows = [...html.matchAll(/class="column__tournament"[^>]*>\s*<a href="([^"#]+)"[^>]*>([^<]*)<\/a><\/td><td[^>]*>([^<]*)</g)];
    const list = rows.map(m => ({ href: m[1], name: decode(m[2]), dates: decode(m[3]) }));
    if (!list.length) throw new Error(`Could not read ${page}`);
    return list;
  }, 30 * DAY);
}

// Wikitext of a tournament and its stage pages, e.g. "M8 World Championship/Swiss Stage".
export async function tournamentText(wiki, href) {
  const title = decodeURIComponent(href.replace(`/${wiki}/`, '')).replace(/_/g, ' ');
  const pages = (await query(wiki, { action: 'query', list: 'allpages', aplimit: '60', apprefix: title })).query.allpages
    .map(p => p.title).filter(t => (t === title || t.startsWith(title + '/')) && !/qualif|showmatch|statistic|broadcast|team_|teams$/i.test(t)).slice(0, 20);
  const out = [];
  for (let i = 0; i < pages.length; i += 10) {
    const res = await query(wiki, { action: 'query', prop: 'revisions', rvprop: 'content', rvslots: 'main', titles: pages.slice(i, i + 10).join('|') });
    for (const p of Object.values(res.query.pages)) out.push(p.revisions?.[0]?.slots.main['*'] ?? '');
  }
  return out;
}

// Liquipedia pages use short team codes; ask it once what each one is called.
export async function codeNames(wiki, codes) {
  const known = await cached(`keep-${wiki}-codes`, 3650 * DAY, async () => ({}));
  const missing = codes.filter(c => !(c in known));
  for (let i = 0; i < missing.length; i += 40) {
    const some = missing.slice(i, i + 40);
    const text = (await query(wiki, { action: 'expandtemplates', prop: 'wikitext', text: some.map((c, k) => `@@${k}={{Team|${c}}}`).join('\n') })).expandtemplates.wikitext;
    for (const chunk of text.split('@@').slice(1)) known[some[parseInt(chunk, 10)]] = decode(chunk.match(/data-highlighting-class="([^"]+)"/)?.[1] ?? '');
  }
  if (missing.length) writeStore(`keep-${wiki}-codes`, { at: Date.now(), value: known });
  return c => known[c] || c;
}

export const isWithin =(href, tournaments) => !!href && !/qualifier/i.test(href) && tournaments.some(t => href === t.href || href.startsWith(t.href + '/'));
export const bothKnown = c => c.names.length === 2 && c.names.every(n => n && n !== 'TBD');
export const stillOn = c => c.start > Date.now() - 7 * HOUR && c.start < Date.now() + 10 * DAY;
