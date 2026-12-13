// Match Analysis: serves the page and keeps the data fresh.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStore, writeStore, pruneCache, MIN } from './lib/core.js';
import * as nba from './lib/nba.js';
import * as dota2 from './lib/dota.js';
import * as cs2 from './lib/cs2.js';
import * as valorant from './lib/valorant.js';

const PORT = +process.env.PORT || 4600;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const GAMES = { nba, cs2, dota2, valorant };
const EVERY = { nba: 10 * MIN, cs2: 10 * MIN, dota2: 10 * MIN, valorant: 10 * MIN };

// Start with the last known data so a restart never shows an empty page.
const state = {};
for (const g of Object.keys(GAMES)) state[g] = { matches: [], accuracy: null, updated: null, loading: true, note: null, error: null, ...readStore('state-' + g), loading: true, error: null };

async function refresh(game) {
  const s = state[game], first = !s.matches.length;
  s.loading = true;
  let latest = null;
  const show = data => { Object.assign(s, data, { updated: Date.now() }); };
  try {
    await GAMES[game].build(data => { latest = data; if (first) show(data); }, note => { s.note = note; });
    show(latest);
    s.error = null;
    writeStore('state-' + game, { matches: s.matches, accuracy: s.accuracy, updated: s.updated });
    console.log(new Date().toLocaleTimeString(), game, 'updated,', s.matches.length, 'matches');
  } catch (e) {
    s.error = e.message;
    console.error(new Date().toLocaleTimeString(), game, 'failed:', e.message);
  }
  s.loading = false; s.note = null;
  const isLive = s.matches.some(m => m.live || Math.abs(m.start - Date.now()) < 10 * MIN);
  setTimeout(refresh, s.error ? 3 * MIN : game === 'nba' && isLive ? MIN : EVERY[game], game);
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/data.json' || pathname === '/api/matches') {
    const games = {};
    for (const [g, s] of Object.entries(state)) {
      games[g] = { loading: s.loading, note: s.note, error: s.error, updated: s.updated, accuracy: s.accuracy };
    }
    const matches = Object.values(state).flatMap(s => s.matches).filter(m => m.start > Date.now() - 7 * 60 * MIN).sort((a, b) => a.start - b.start);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ now: Date.now(), games, matches }));
  }
  if (pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
  }
  res.writeHead(404).end('Not found');
});
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Already running at http://localhost:${PORT}` : e.message);
  process.exit(e.code === 'EADDRINUSE' ? 0 : 1);
});
// Only this computer can open it.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Match Analysis is live at http://localhost:${PORT}`);
  pruneCache();
  setInterval(pruneCache, 24 * 60 * MIN);
  for (const g of Object.keys(GAMES)) refresh(g);
});
