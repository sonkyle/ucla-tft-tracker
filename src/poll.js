// Poll the Riot API once: record each player's ranked state (only when it
// changed) and download any matches we haven't stored yet.
//
//   node src/poll.js [--max-matches 400] [--data data] [--config config.json]

import path from 'node:path';
import { RiotClient } from './riot.js';
import { ROOT, arg, loadEnv, loadConfig, DataStore, normalizeMatch, writeJson } from './store.js';
import { RANKED_QUEUE, matchTime, apexCutoffs } from './stats.js';
import { fetchProfileLp } from './tactics.js';
import { fetchMetaTftLp } from './metatft.js';
import { syncIcons, idsInMatches } from './icons.js';

const PAGE = 20;

loadEnv();
const cfg = loadConfig(arg('config', path.join(ROOT, 'config.json')));
const store = new DataStore(arg('data', path.join(ROOT, 'data')));
let budget = Number(arg('max-matches', 400));
const riot = new RiotClient(process.env.RIOT_API_KEY, cfg.platform);

const sameState = (a, b) =>
  a.tier === b.tier && a.rank === b.rank && a.lp === b.lp && a.wins === b.wins && a.losses === b.losses;

let errors = 0;
const log = (...a) => console.log(...a);

// 1. Riot ID -> PUUID (cached in data/players.json)
for (const p of cfg.players) {
  let rec = store.players[p.key];
  if (!rec?.puuid) {
    const acct = await riot.account(p.gameName, p.tagLine);
    if (!acct) {
      console.error(`✗ Riot ID not found: ${p.riotId} (check spelling and tag in config.json)`);
      errors++;
      continue;
    }
    rec = store.players[p.key] = { riotId: `${acct.gameName}#${acct.tagLine}`, puuid: acct.puuid, backfilled: false };
    log(`resolved ${p.riotId}`);
  }
  p.puuid = rec.puuid;
}
const active = cfg.players.filter((p) => p.puuid);
const tracked = new Set(active.map((p) => p.puuid));

// 2. Ranked snapshots. All players are checked first so snapshot times line up.
const now = Date.now();
let snapsAdded = 0;
for (const p of active) {
  try {
    const entries = (await riot.leagueEntries(p.puuid)) ?? [];
    const e = entries.find((x) => x.queueType === 'RANKED_TFT');
    const snap = e
      ? { t: now, tier: e.tier, rank: e.rank, lp: e.leaguePoints, wins: e.wins, losses: e.losses }
      : { t: now, tier: null, rank: null, lp: 0, wins: 0, losses: 0 };
    const list = (store.snapshots[p.puuid] ??= []);
    if (!list.length || !sameState(list.at(-1), snap)) {
      list.push(snap);
      snapsAdded++;
      log(`rank  ${p.name}: ${snap.tier ? `${snap.tier} ${snap.rank} ${snap.lp} LP (${snap.wins + snap.losses} games)` : 'unranked'}`);
    }
  } catch (err) {
    console.error(`✗ league lookup failed for ${p.name}: ${err.message}`);
    errors++;
  }
}

// 2b. Grandmaster / Challenger LP cutoffs (they move daily), for the rank chart's tier bands.
//     Three league calls, at most twice a day. Failures are warnings only, and the next run tries again.
if (now - (store.cutoffs.t ?? 0) >= 12 * 3600e3) {
  try {
    const lps = async (tier) => ((await riot.apexLeague(tier))?.entries ?? []).map((e) => e.leaguePoints);
    const all = [...await lps('master'), ...await lps('grandmaster'), ...await lps('challenger')];
    // LP of the 750th / 250th player, but never below 200 LP for Grandmaster and 500 for Challenger (early in a set,
    // the minimums).
    const { grandmaster, challenger } = apexCutoffs(all);
    store.cutoffs = { t: now, grandmaster, challenger };
    log(`cutoffs Grandmaster ${grandmaster} LP, Challenger ${challenger} LP (${all.length} players in Master+)`);
  } catch (err) {
    console.warn(`! apex cutoff lookup failed: ${err.message}`);
  }
}

// 2c. Who's in a game right now (Riot shows games in progress; there's no way to see who's in queue). Saved to
//     data/live.json, which isn't committed: it's only true until the next check, and committing it would make
//     a commit every run. Failures are warnings only. The site doesn't show this at the moment: in Nov 2026
//     Riot's lookup answered 404 for a player who was in a game.
const live = { checkedAt: now, players: {} };
for (const p of active) {
  try {
    const g = await riot.activeGame(p.puuid);
    if (!g) continue;
    // gameStartTime is 0 during loading; gameLength (seconds) counts from the start of the game
    live.players[p.puuid] = { gameId: g.gameId ?? null, queue: g.gameQueueConfigId ?? null, start: g.gameStartTime || null, length: g.gameLength ?? null };
    log(`live  ${p.name} is in a game (queue ${g.gameQueueConfigId}, ${Math.round((g.gameLength ?? 0) / 60)} min)`);
  } catch (err) {
    console.warn(`! live game lookup failed for ${p.name}: ${err.message}`);
  }
}
writeJson(path.join(store.dir, 'live.json'), live);

// Riot only reports a player's rank right now, so a lookup counts as their rank for a game only if the game just
// ended. Games found later than this, and re-downloads of older games, get no rank.
const RANK_FRESH_MS = 60 * 60e3;

/** Everyone in a game: puuid -> { tier, rank, lp }, or null if unranked. A failed lookup just leaves that player out. */
async function lobbyRanks(raw) {
  const ranks = new Map();
  for (const { puuid } of raw.info.participants) {
    try {
      const e = (await riot.leagueEntries(puuid))?.find((x) => x.queueType === 'RANKED_TFT');
      ranks.set(puuid, e ? { tier: e.tier, rank: e.rank, lp: e.leaguePoints } : null);
    } catch (err) {
      console.warn(`! rank lookup failed: ${err.message}`);
    }
  }
  return ranks;
}

// 3. Match history. First run pages back to `trackFrom`; later runs stop at
//    the first match we already have. `--max-matches` caps API use per run so
//    a big backfill is spread over several runs instead of timing out.
let fetched = 0;
for (const p of active) {
  const rec = store.players[p.key];
  // Caught up = history already downloaded back to (at least) the current trackFrom.
  // Moving trackFrom earlier makes this false, so older games get fetched once.
  // A player added mid-season (firstWeek in config) only has games from that week on fetched.
  const startTime = Math.floor(Math.max(cfg.trackFromMs ?? 0, p.firstWeekMs ?? 0) / 1000) || undefined;
  const caughtUp = rec.backfilled && (rec.backfilledFrom ?? Infinity) <= (startTime ?? 0);
  try {
    const fresh = [];
    let reachedEnd = false;
    for (let start = 0; ; start += PAGE) {
      const ids = (await riot.matchIds(p.puuid, { start, count: PAGE, startTime })) ?? [];
      const unknown = ids.filter((id) => !store.matches.get(id)?.players[p.puuid]);
      fresh.push(...unknown);
      if (ids.length < PAGE) { reachedEnd = true; break; }
      if (caughtUp && unknown.length < ids.length) break;
      if (fresh.length >= budget) break;
    }
    const todo = fresh.slice(0, budget);
    for (const id of todo) {
      const raw = await riot.match(id);
      budget--;
      if (!raw) continue;
      const existing = store.matches.get(id);
      const justEnded = !existing && now - raw.info.game_datetime < RANK_FRESH_MS;
      store.matches.set(id, normalizeMatch(raw, tracked, existing, justEnded ? await lobbyRanks(raw) : undefined));
      fetched++;
    }
    if (reachedEnd && todo.length === fresh.length) {
      rec.backfilled = true;
      rec.backfilledFrom = Math.min(rec.backfilledFrom ?? Infinity, startTime ?? 0);
    }
    if (todo.length < fresh.length) rec.backfilled = false;
    if (todo.length) log(`games ${p.name}: +${todo.length}${rec.backfilled ? '' : ' (backfill continues next run)'}`);
  } catch (err) {
    console.error(`✗ match history failed for ${p.name}: ${err.message}`);
    errors++;
  }
  store.save(); // save as we go so an interrupted backfill keeps its progress
}

// 3b. Matches saved before the tracker kept each player's tactician and the other boards in the lobby:
//     re-download them (newest first) with whatever is left of this run's match budget, so the backfill
//     spreads over a few runs.
let refreshed = 0;
{
  const stale = [...store.matches.values()]
    .filter((m) => !m.others || Object.entries(m.players).some(([puuid, pp]) => tracked.has(puuid) && !('tactician' in pp)))
    .sort((a, b) => b.datetime - a.datetime);
  for (const m of stale.slice(0, Math.max(0, budget))) {
    try {
      const raw = await riot.match(m.id);
      budget--;
      if (!raw) continue;
      store.matches.set(m.id, normalizeMatch(raw, tracked, m));
      refreshed++;
      if (refreshed % 50 === 0) store.save();
    } catch (err) {
      console.error(`✗ re-download of ${m.id} failed: ${err.message}`);
      break;
    }
  }
  if (refreshed) log(`games re-downloaded ${refreshed} older match(es)${stale.length > refreshed ? `, ${stale.length - refreshed} left for next run` : ''}`);
}

// 4. Per-game LP (and rank before/after) from tactics.tools, then MetaTFT for games tactics.tools doesn't have,
//    to fill in games whose LP Riot can't give us (see src/tactics.js, src/metatft.js). Only players with recent
//    ranked games still missing a number are fetched, each source at most every 20 minutes. MetaTFT is asked
//    again only once a missing game has finished since its last answer (plus time for it to see the new rank),
//    so games it never has (a set's first 4) don't refetch it. Failures are warnings only.
let lpFilled = 0;
{
  const RECENT = 3 * 24 * 3600e3, MIN_GAP = 20 * 60e3, METATFT_LAG = 30 * 60e3;
  for (const p of active) {
    const ext = (store.externalLp[p.puuid] ??= { fetchedAt: 0, games: {} });
    const missing = () => [...store.matches.values()].filter((m) =>
      m.players[p.puuid] && m.queue === RANKED_QUEUE && matchTime(m) > now - RECENT && !(m.id in ext.games));
    // `ranks` was added later; data saved before then is fetched once more to get it.
    const stale = !ext.fetchedAt || !ext.ranks;
    if (cfg.tacticsTools !== false && (stale || (missing().length && now - ext.fetchedAt >= MIN_GAP))) {
      try {
        const { games, ranks } = await fetchProfileLp(p.gameName, p.tagLine, cfg.platform);
        const before = Object.keys(ext.games).length;
        Object.assign(ext.games, games);
        ext.ranks = Object.assign(ext.ranks ?? {}, ranks);
        ext.fetchedAt = now;
        const added = Object.keys(ext.games).length - before;
        lpFilled += added;
        if (added) log(`lp    ${p.name}: ${added} game(s) from tactics.tools`);
      } catch (err) {
        ext.fetchedAt = now; // don't retry a failing page every run
        console.warn(`! tactics.tools lookup failed for ${p.name}: ${err.message}`);
      }
    }
    // `times` (when each game ended, for the rank chart) was added later; data saved before then is fetched once more.
    const lastAsked = ext.metatftAt ?? 0;
    if (cfg.metatft !== false && now - lastAsked >= MIN_GAP
      && (!ext.times || missing().some((m) => matchTime(m) > lastAsked - METATFT_LAG))) {
      try {
        const { games, ranks, times } = await fetchMetaTftLp(p.gameName, p.tagLine, cfg.platform);
        ext.ranks ??= {};
        ext.times = Object.assign(ext.times ?? {}, times);
        let added = 0;
        for (const [id, lp] of Object.entries(games)) {
          if (id in ext.games) continue; // tactics.tools' number stays
          ext.games[id] = lp;
          ext.ranks[id] = ranks[id];
          added++;
        }
        lpFilled += added;
        if (added) log(`lp    ${p.name}: ${added} game(s) from MetaTFT`);
      } catch (err) {
        console.warn(`! MetaTFT lookup failed for ${p.name}: ${err.message}`);
      }
      ext.metatftAt = now;
    }
  }
}

// 5. Trait/item icons and names for anything that doesn't have them yet (about once per set). Warnings only.
let iconsAdded = 0;
try {
  iconsAdded = await syncIcons(idsInMatches(store.matches.values()), path.join(ROOT, 'site', 'img'), store.icons);
  if (iconsAdded) log(`icons ${iconsAdded} new trait/item icon(s)`);
} catch (err) {
  console.warn(`! icon download failed: ${err.message}`);
}

store.save();
log(`done: ${snapsAdded} rank change(s), ${fetched} new match(es), ${lpFilled} LP value(s) from tactics.tools / MetaTFT, ${riot.requests} API calls`);
if (errors && errors >= active.length) process.exit(1);
