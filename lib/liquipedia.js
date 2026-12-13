// Match schedules and tournament tiers from Liquipedia's API (CC BY-SA 3.0).
import { cached, download, decode, MIN, HOUR, DAY } from './core.js';

const api = (wiki, params) => `https://liquipedia.net/${wiki}/api.php?format=json&${new URLSearchParams(params)}`;

export async function parsePage(wiki, page) {
  const json = JSON.parse(await download(api(wiki, { action: 'parse', prop: 'text', redirects: '1', page }), 'liquipediaParse'));
  if (!json.parse) throw new Error(`Liquipedia has no page ${page}`);
  return json.parse.text['*'].replace(/&#95;/g, '_');
}
export const query = async (wiki, params) => JSON.parse(await download(api(wiki, params), 'liquipedia'));

// Upcoming and live matches for one game.
export function schedule(wiki) {
  return cached(`lp-schedule-${wiki}`, 9 * MIN, async () => {
    const html = await parsePage(wiki, 'Liquipedia:Matches');
    const upcoming = html.split('data-match-ticker-type="recent"')[0];
    const cards = upcoming.split('<div class="match-ticker-card" ').slice(1).map(card => {
      const names = [...card.matchAll(/<div class="team-name">([^<]*)</g)].map(m => decode(m[1]).trim());
      const link = card.match(/match-ticker-card-tournament-name"[^>]*><a href="([^"#]+)[^>]*>([^<]*)/);
      const scores = [...card.matchAll(/opponent-score[^"]*">([^<]*)</g)].map(m => parseInt(m[1], 10));
      return {
        start: +card.match(/data-match-timestamp="(\d+)"/)?.[1] * 1000,
        names, href: link?.[1], event: decode(link?.[2] ?? ''),
        bo: +(card.match(/Bo(\d)/)?.[1] ?? 0) || null,
        score: scores.length >= 2 && scores.every(Number.isFinite) ? scores.slice(0, 2) : null,
      };
    });
    if (!cards.length) throw new Error('Liquipedia schedule came back empty');
    return cards;
  }, 6 * HOUR);
}

// Liquipedia's own list of top tier tournaments: [{ href, name, dates }]
export function topTournaments(wiki, page) {
  return cached(`lp-top-${wiki}`, DAY, async () => {
    const html = await parsePage(wiki, page);
    const rows = [...html.matchAll(/class="column__tournament"[^>]*>\s*<a href="([^"#]+)"[^>]*>([^<]*)<\/a><\/td><td[^>]*>([^<]*)</g)];
    const list = rows.map(m => ({ href: m[1], name: decode(m[2]), dates: decode(m[3]) }));
    if (!list.length) throw new Error(`Could not read ${page}`);
    return list;
  }, 30 * DAY);
}

export const isWithin = (href, tournaments) => !!href && !/qualifier/i.test(href) && tournaments.some(t => href === t.href || href.startsWith(t.href + '/'));
export const bothKnown = c => c.names.length === 2 && c.names.every(n => n && n !== 'TBD');
export const stillOn = c => c.start > Date.now() - 7 * HOUR && c.start < Date.now() + 10 * DAY;
