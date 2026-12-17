// Per-game LP and rank from MetaTFT, for games tactics.tools doesn't have (see src/tactics.js).
//
// MetaTFT's public profile API lists a player's games this set by Riot match ID, and their rank each time
// their count of ranked games went up (ranked_rating_changes: the rank after N games). Sorted by time, the
// Nth ranked game of the set is the one that took the count to N, so its rank before and after are the
// entries for N-1 and N. MetaTFT has no entry for some counts (always a set's first 4 games, and a game
// now and then when two finished between its checks); those games are left out. If its game list and its
// count disagree (a game missing from the list, or a rank it hasn't caught up with yet), nothing is used.

import { parseRank, ladderScore } from './stats.js';

const RANKED = 1100;

export function profileApiUrl(gameName, tagLine, platform) {
  return `https://api.metatft.com/public/profile/lookup_by_riotid/${platform.toUpperCase()}/`
    + `${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}?source=full_profile`;
}

/**
 * Per-game LP out of a MetaTFT profile, in tactics.tools' format, plus when each game ended:
 *   { games: { matchId: lpDelta }, ranks: { matchId: { before: [tier, div, lp], after: [...] } }, times: { matchId: ms } }
 * The times let the rank chart use games that aren't stored (from before a player's first week on the site).
 * Empty when the profile's games and ranks don't line up; null when it isn't a profile at all.
 */
export function parseMetaTftProfile(profile) {
  const changes = profile?.ranked_rating_changes, matches = profile?.matches;
  if (!Array.isArray(changes) || !Array.isArray(matches)) return null;
  const games = {}, ranks = {}, times = {};
  const ranked = changes.filter((r) => r?.queue_id === RANKED && r.tft_set_name && Number.isInteger(r.num_games));
  if (!ranked.length) return { games, ranks, times };
  // The current set is the newest entry's (timestamps are ISO strings, so they sort as text).
  const set = ranked.reduce((a, b) => (String(b.created_timestamp) > String(a.created_timestamp) ? b : a)).tft_set_name;
  const rankAfter = new Map();
  for (const r of ranked) {
    const rank = r.tft_set_name === set ? parseRank(r.rating_text) : null;
    if (rank) rankAfter.set(r.num_games, [rank.tier, rank.rank, rank.lp]);
  }
  const setGames = matches
    .filter((m) => m?.queue_id === RANKED && m.tft_set === set && typeof m.riot_match_id === 'string' && Number.isFinite(m.match_timestamp))
    .sort((a, b) => a.match_timestamp - b.match_timestamp);
  if (!rankAfter.size || setGames.length !== Math.max(...rankAfter.keys())) return { games, ranks, times };
  const score = ([tier, rank, lp]) => ladderScore({ tier, rank, lp });
  setGames.forEach((m, i) => {
    const before = rankAfter.get(i), after = rankAfter.get(i + 1);
    if (!before || !after) return;
    games[m.riot_match_id] = score(after) - score(before);
    ranks[m.riot_match_id] = { before, after };
    times[m.riot_match_id] = m.match_timestamp; // the game's end (game start + its length)
  });
  return { games, ranks, times };
}

export async function fetchMetaTftLp(gameName, tagLine, platform) {
  const res = await fetch(profileApiUrl(gameName, tagLine, platform), {
    headers: { 'user-agent': 'tft-team-tracker/1.0 (weekly LP tracker for a college team)' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const parsed = parseMetaTftProfile(await res.json());
  if (!parsed) throw new Error('reply had no profile data (the API may have changed)');
  return parsed;
}
