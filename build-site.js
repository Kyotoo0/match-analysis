// Builds the online version once: a plain web page plus data.json.
// GitHub runs this on a schedule, so no computer of yours has to be on.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStore, writeStore, pruneCache, MIN } from './lib/core.js';
import * as nba from './lib/nba.js';
import * as dota2 from './lib/dota.js';
import * as pba from './lib/pba.js';
import * as lol from './lib/lol.js';
import * as mlbb from './lib/mlbb.js';
import * as cs2 from './lib/cs2.js';
import * as valorant from './lib/valorant.js';
import { makeIcons } from './lib/icons.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url)), OUT = path.join(ROOT, 'dist');
const GAMES = { nba, pba, dota2, lol, cs2, valorant, mlbb };
const LIMIT = 12 * MIN;

pruneCache();
const state = {};
const build = list => Promise.all(list.map(async ([game, mod]) => {
  const old = readStore('state-' + game);
  let latest = null;
  try {
    let timer;
    await Promise.race([
      mod.build(d => { latest = d; }, () => {}),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error('took too long')), LIMIT); }),
    ]).finally(() => clearTimeout(timer));
    state[game] = { ...latest, updated: Date.now(), error: null };
    writeStore('state-' + game, { matches: latest.matches, accuracy: latest.accuracy, teams: latest.teams, schedule: latest.schedule, updated: state[game].updated });
    console.log(`${game}: ${latest.matches.length} matches`);
  } catch (e) {
    // Keep showing the last good data for this game.
    state[game] = { matches: old?.matches ?? [], accuracy: old?.accuracy ?? null, teams: old?.teams, schedule: old?.schedule, updated: old?.updated ?? null, error: e.message };
    console.log(`::warning::${game} could not update: ${e.message}`);
  }
}));
await build(Object.entries(GAMES));
// The next update is 3 hours away, so give a game that failed one more try.
const again = Object.entries(GAMES).filter(([g]) => state[g].error);
if (again.length) {
  console.log('Trying again in 2 minutes: ' + again.map(x => x[0]).join(', '));
  await new Promise(r => setTimeout(r, 2 * MIN));
  await build(again);
}

const failed = Object.values(state).filter(s => s.error).length;
if (failed === Object.keys(GAMES).length) { console.error('Nothing could be updated; leaving the site as it is.'); process.exit(1); }

const games = {};
for (const [g, s] of Object.entries(state)) games[g] = { loading: false, note: null, error: s.error, updated: s.updated, accuracy: s.accuracy, ...(s.teams ? { teams: s.teams } : {}), ...(s.schedule ? { schedule: s.schedule } : {}) };
const matches = Object.values(state).flatMap(s => s.matches).filter(m => m.start > Date.now() - 7 * 60 * MIN).sort((a, b) => a.start - b.start);
fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, 'public'))) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(OUT, f));
for (const [name, png] of Object.entries(makeIcons())) fs.writeFileSync(path.join(OUT, name), png);
fs.writeFileSync(path.join(OUT, 'data.json'), JSON.stringify({ now: Date.now(), games, matches }));
console.log(`Built ${matches.length} matches, ${failed} of ${Object.keys(GAMES).length} games failed`);
process.exit(0);
