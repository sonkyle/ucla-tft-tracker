// Pure functions: ladder math, week math, LP attribution, weekly roll-ups.
// No I/O here so everything is unit-testable.

export const RANKED_QUEUE = 1100;

export const TIERS = [
  'IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND',
  'MASTER', 'GRANDMASTER', 'CHALLENGER',
];
const DIVISIONS = { IV: 0, III: 1, II: 2, I: 3 };
export const APEX_BASE = 7 * 400; // Master 0 LP on the absolute ladder

/**
 * Convert tier/division/LP into one number so LP changes can be subtracted
 * across promotions/demotions. Iron IV 0 LP = 0, each division = 100,
 * Master/GM/Challenger share one LP scale starting at 2800.
 */
export function ladderScore(s) {
  if (!s || !s.tier) return null;
  const ti = TIERS.indexOf(s.tier);
  if (ti < 0) return null;
  if (ti >= 7) return APEX_BASE + s.lp;
  return ti * 400 + (DIVISIONS[s.rank] ?? 0) * 100 + s.lp;
}

// League entries count wins (top-4 finishes) and losses (5th-8th), so their sum is games played.
export function gamesPlayed(s) {
  return s && s.tier ? s.wins + s.losses : null;
}

/**
 * When the player's rank was reset (a new set starts everyone over), from their rank checks sorted by time: the
 * first check after a ranked one that shows fewer games played, or that shows them unranked with no ranked check
 * since (reset, no games yet). A one-off unranked check followed by the same game count isn't a reset.
 * @returns reset times, oldest first
 */
export function rankResets(snaps) {
  const out = [];
  let last = null, firstAfter = null; // the last ranked check, and the first check of any kind after it
  for (const s of snaps) {
    if (!s.tier) {
      if (last && firstAfter == null) firstAfter = s.t;
      continue;
    }
    if (last && gamesPlayed(s) < gamesPlayed(last)) out.push(firstAfter ?? s.t);
    last = s;
    firstAfter = null;
  }
  if (last && firstAfter != null) out.push(firstAfter);
  return out;
}

// ---------------------------------------------------------------- match times

/** Is game_datetime the end of the game? (True when it sits ~game_length after gameCreation.) */
function datetimeIsEnd(m) {
  return !m.created || Math.abs(m.datetime - m.created - m.length * 1000) < 5 * 60e3;
}

/** Best estimate of when the game ended (ms). */
export function matchTime(m) {
  return datetimeIsEnd(m) ? m.datetime : m.created + m.length * 1000;
}

/** Best estimate of when this participant was knocked out — that's when their LP changes. */
export function elimTime(m, p) {
  const elimMs = (p.elim ?? m.length) * 1000;
  return datetimeIsEnd(m)
    ? m.datetime - (m.length * 1000 - elimMs)
    : m.created + elimMs;
}

// ---------------------------------------------------------------- LP attribution

/**
 * Snapshots are only stored when a player's ranked state changes, and each one
 * records the first poll that saw it. So consecutive snapshots (a, b) bound a
 * window (a.t, b.t] in which every ranked game that moved a→b ended.
 *
 * Each ranked match is dropped into the window containing its elimination time.
 * When a window holds exactly as many matches as the game counter rose by, the
 * LP change is attributed to them (exactly when it's one game, as a combined
 * total when the poller missed a game in between).
 *
 * @param snaps  [{t, tier, rank, lp, wins, losses}] sorted by t (tier null = unranked)
 * @param games  [{id, e}] the player's ranked games, e = elimination time
 * @returns { transitions, lpByMatch: Map<matchId, {delta, games, at?}> }  (at = rank-check time, only when games > 1)
 */
export function attributeLp(snaps, games, toleranceMs = 5 * 60e3) {
  const transitions = [];
  for (let i = 1; i < snaps.length; i++) {
    const a = snaps[i - 1], b = snaps[i];
    const ga = gamesPlayed(a), gb = gamesPlayed(b);
    const sa = ladderScore(a), sb = ladderScore(b);
    const sameSeason = ga != null && gb != null && gb >= ga;
    transitions.push({
      from: a.t,
      to: b.t,
      dGames: sameSeason ? gb - ga : 0,
      dScore: sameSeason && sa != null && sb != null ? sb - sa : null,
      matches: [],
    });
  }
  if (!transitions.length) return { transitions, lpByMatch: new Map() };

  const sorted = [...games].sort((x, y) => x.e - y.e);
  let w = 0;
  for (const g of sorted) {
    if (g.e <= transitions[0].from || g.e > transitions.at(-1).to) continue;
    while (transitions[w].to < g.e) w++;
    transitions[w].matches.push(g);
  }

  // Elimination times are estimates; if a poll landed right around a knockout,
  // a game can fall one window late/early. Fix up neighbouring windows whose
  // counts are off by exactly one in opposite directions.
  for (let i = 0; i + 1 < transitions.length; i++) {
    const A = transitions[i], B = transitions[i + 1];
    if (A.matches.length < A.dGames && B.matches.length > B.dGames &&
        B.matches[0].e - A.to <= toleranceMs) {
      A.matches.push(B.matches.shift());
    } else if (A.matches.length > A.dGames && B.matches.length < B.dGames &&
               A.to - A.matches.at(-1).e <= toleranceMs) {
      B.matches.unshift(A.matches.pop());
    }
  }

  const lpByMatch = new Map();
  for (const tr of transitions) {
    tr.attributed = tr.dGames > 0 && tr.dScore != null && tr.matches.length === tr.dGames;
    if (tr.attributed) {
      // A combined change carries the time of the rank check (`at`) so the site can group those games and show the total once.
      const lp = tr.dGames > 1 ? { delta: tr.dScore, games: tr.dGames, at: tr.to } : { delta: tr.dScore, games: tr.dGames };
      for (const g of tr.matches) lpByMatch.set(g.id, lp);
    }
  }
  return { transitions, lpByMatch };
}

/**
 * Combine our own LP attribution with per-game LP from tactics.tools.
 * - Our exact single-game numbers win.
 * - Otherwise a tactics.tools number is used ({..., src: 'tactics.tools'}).
 * - Games of a combined group that tactics.tools doesn't cover share what's left of the
 *   group's total; if only one is left, that remainder is its exact LP.
 *
 * @param ranked     [{id}] the player's ranked games
 * @param lpByMatch  from attributeLp
 * @param ext        { matchId: lpDelta } from tactics.tools
 * @returns Map<matchId, {delta, games, at?, src?}>
 */
export function mergeLp(ranked, lpByMatch, ext) {
  const out = new Map();
  const groups = new Map(); // rank-check time -> games in that combined group
  for (const g of ranked) {
    const own = lpByMatch.get(g.id);
    if (own?.games === 1) out.set(g.id, own);
    else if (Number.isFinite(ext[g.id])) out.set(g.id, { delta: ext[g.id], games: 1, src: 'tactics.tools' });
    if (own && own.games > 1) {
      if (!groups.has(own.at)) groups.set(own.at, { total: own.delta, at: own.at, games: [] });
      groups.get(own.at).games.push(g);
    }
  }
  for (const grp of groups.values()) {
    const open = grp.games.filter((g) => !out.has(g.id));
    if (!open.length) continue;
    const known = grp.games.filter((g) => out.has(g.id)).reduce((s, g) => s + out.get(g.id).delta, 0);
    const rest = grp.total - known;
    const lp = open.length === 1 ? { delta: rest, games: 1 } : { delta: rest, games: open.length, at: grp.at };
    for (const g of open) out.set(g.id, lp);
  }
  return out;
}

/**
 * Rank-over-time points [[t, ladderScore, tier]] for the chart. Where tactics.tools or MetaTFT has
 * each game's rank before/after, that's one point per game (so the line matches the weekly LP bars).
 * Each unbroken run of such games replaces our own rank checks during it; the rank checks stay
 * everywhere else (between runs: games neither source has, a new set's rank reset). Repeated values
 * are dropped.
 *
 * @param snaps  player's snapshots sorted by t
 * @param games  [{id, time, e}] the player's ranked games (e = elimination time)
 * @param ranks  { matchId: { before: [tier, div, lp], after: [tier, div, lp] } }
 */
export function rankHistory(snaps, games, ranks = {}) {
  // Each point is [t, score, tier]; the tier is kept because Master/Grandmaster/Challenger
  // share one LP scale, so the score alone can't say which of them a point is.
  const point = (t, tier, rank, lp) => [t, ladderScore({ tier, rank, lp }), tier];
  let pts = snaps.filter((s) => s.tier).map((s) => point(s.t, s.tier, s.rank, s.lp));
  const runs = [];
  let run = null;
  for (const g of [...games].sort((a, b) => a.e - b.e)) {
    if (!ranks[g.id]) run = null; // a game with no per-game rank ends the run
    else if (run) run.push(g);
    else runs.push((run = [g]));
  }
  for (const r of runs) {
    const start = r[0].time, end = r.at(-1).e;
    pts = [
      ...pts.filter(([t]) => t < start),
      point(start, ...ranks[r[0].id].before),
      ...r.map((g) => point(g.e, ...ranks[g.id].after)),
      ...pts.filter(([t]) => t > end),
    ];
  }
  pts = pts.filter(([, v]) => v != null);
  return pts.filter(([, v, tier], i) => i === 0 || v !== pts[i - 1][1] || tier !== pts[i - 1][2]);
}

/**
 * Challenger is ladder ranks 1-250 and Grandmaster 251-750, by LP. Each also has a minimum: a player
 * ranked 5th with 450 LP isn't Challenger.
 */
export const APEX_TIERS = {
  challenger: { lastRank: 250, minLp: 500 },
  grandmaster: { lastRank: 750, minLp: 200 },
};

/**
 * LP needed for Grandmaster and Challenger, from the LP of everyone in Master, Grandmaster and Challenger.
 * Riot re-sorts those tiers about once a day, so this ranks everyone by LP instead of trusting the tier lists.
 * The cutoff is the LP of the tier's last rank (750th / 250th), or the minimum when that's lower or nobody
 * holds that rank yet.
 */
export function apexCutoffs(lps) {
  const sorted = [...lps].sort((a, b) => b - a);
  const cutoff = ({ lastRank, minLp }) => Math.max(minLp, sorted[lastRank - 1] ?? 0);
  return { grandmaster: cutoff(APEX_TIERS.grandmaster), challenger: cutoff(APEX_TIERS.challenger) };
}

/**
 * Every known rank for a player, oldest first: our rank checks plus tactics.tools' rank after each
 * ranked game (at the game's end time). Used for "rank at end of week".
 *
 * @param snaps  player's snapshots
 * @param games  [{id, e}] the player's ranked games (e = elimination time)
 * @param ranks  { matchId: { after: [tier, div, lp] } } from tactics.tools
 */
export function rankPoints(snaps, games, ranks = {}) {
  // Unranked checks stay in (tier null), so after a new set's rank reset the rank reads as unranked, not last set's.
  const pts = snaps.map((s) => (s.tier ? { t: s.t, tier: s.tier, rank: s.rank, lp: s.lp } : { t: s.t, tier: null }));
  for (const g of games) {
    const a = ranks[g.id]?.after;
    if (a) pts.push({ t: g.e, tier: a[0], rank: a[1], lp: a[2] });
  }
  return pts.sort((x, y) => x.t - y.t);
}

const TIER_ABBR = { I: 'IRON', B: 'BRONZE', S: 'SILVER', G: 'GOLD', P: 'PLATINUM', E: 'EMERALD', D: 'DIAMOND', M: 'MASTER', GM: 'GRANDMASTER', C: 'CHALLENGER' };
const DIV_NAMES = { 1: 'I', 2: 'II', 3: 'III', 4: 'IV', I: 'I', II: 'II', III: 'III', IV: 'IV' };

/**
 * Parse a hand-written rank like "D3 26", "Diamond III 26 LP", "GM 512" or "Master 0".
 * @returns {tier, rank, lp} or null if it doesn't look like a rank
 */
export function parseRank(text) {
  const m = /^\s*([a-z]+?)\s*(iv|iii|ii|i|[1-4])?\s+(\d+)\s*(lp)?\s*$/i.exec(String(text ?? ''));
  if (!m) return null;
  const word = m[1].toUpperCase();
  const tier = TIER_ABBR[word] ?? (TIERS.includes(word) ? word : null);
  if (!tier) return null;
  const apex = TIERS.indexOf(tier) >= 7;
  const rank = apex ? 'I' : DIV_NAMES[(m[2] ?? '').toUpperCase()];
  if (!rank) return null;
  return { tier, rank, lp: Number(m[3]) };
}

// ---------------------------------------------------------------- week math

const fmtCache = new Map();
function zonedParts(t, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, x.value]));
  return {
    y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second,
    wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
  };
}

function tzOffset(t, tz) {
  const p = zonedParts(t, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000;
}

/** UTC ms of local time on y-m-d in tz, `minutes` after midnight (DST-safe; out-of-range days roll over). */
export function zonedTime(y, m, d, minutes, tz) {
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  const first = guess - tzOffset(guess, tz);
  return guess - tzOffset(first, tz);
}

/** UTC ms of local midnight on y-m-d in tz (DST-safe). */
export const zonedMidnight = (y, m, d, tz) => zonedTime(y, m, d, 0, tz);

/**
 * Week containing instant t. Weeks start on weekday `weekStartsOn` (0 = Sunday) at `startMinutes` after local
 * midnight. key = local date of the week's first full day: the start day itself when weeks start at midnight,
 * otherwise the day after (weeks starting Wednesday 22:00 are named by their Thursday), e.g. "2026-11-05".
 */
export function weekOf(t, tz, weekStartsOn = 1, startMinutes = 0) {
  const p = zonedParts(t, tz);
  let back = (p.wd - weekStartsOn + 7) % 7;
  if (back === 0 && p.h * 60 + p.mi < startMinutes) back = 7; // on the start day, but before the start time
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d - back + (startMinutes ? 1 : 0)));
  return weekFromKey(day.toISOString().slice(0, 10), tz, startMinutes);
}

export function weekFromKey(key, tz, startMinutes = 0) {
  const [y, m, d] = key.split('-').map(Number);
  const startDay = startMinutes ? d - 1 : d;
  return { key, start: zonedTime(y, m, startDay, startMinutes, tz), end: zonedTime(y, m, startDay + 7, startMinutes, tz) };
}

/**
 * Like weekOf, but the start time only applies from the week starting on local date `since` (a start day).
 * Weeks before then keep starting at midnight, and the last of them runs on until the new start time.
 */
export function weekOfFrom(t, tz, weekStartsOn = 1, startMinutes = 0, since = null) {
  if (!since || !startMinutes) return weekOf(t, tz, weekStartsOn, startMinutes);
  const [y, m, d] = since.split('-').map(Number);
  const change = zonedTime(y, m, d, startMinutes, tz);
  if (t >= change) return weekOf(t, tz, weekStartsOn, startMinutes);
  const w = weekOf(t, tz, weekStartsOn, 0);
  if (w.end < zonedMidnight(y, m, d, tz)) return w;
  const last = weekFromKey(new Date(Date.UTC(y, m - 1, d - 7)).toISOString().slice(0, 10), tz);
  return { ...last, end: change };
}

/** Every week from the one containing `from` to the one containing `to`, newest first. */
export function weekRange(from, to, tz, weekStartsOn = 1, startMinutes = 0, since = null) {
  const at = (t) => weekOfFrom(t, tz, weekStartsOn, startMinutes, since);
  const weeks = [];
  let w = at(to);
  const first = at(from).key;
  while (true) {
    weeks.push(w);
    if (w.key <= first) break;
    w = at(w.start - 1);
  }
  return weeks;
}

/**
 * The team's week calendar when it changes over time (school terms, breaks, a special week like finals).
 *   cadences  [{ from, weekStartsOn, startMinutes }]: from instant `from` (UTC ms; -Infinity for the first) until the
 *             next entry's, weeks start on weekday weekStartsOn (0 = Sunday), startMinutes after local midnight.
 *   fixed     [UTC ms]: instants that always start a week (a term, a special week). Each cadence change is one too.
 * A regular weekly start that comes less than half a week before or after a fixed one is skipped, so that short
 * stretch joins a neighboring week instead of becoming a stub week. For example, if weeks switch from Wednesday nights
 * to Sundays, the last Wednesday-night week runs on until that Sunday; and a week fixed to start Wednesday midnight
 * isn't cut off by the regular start at 10pm that day. A longer stretch (half a week or more) stays its own week.
 * Keys name each week by its first full local day, as in weekOf.
 * @returns { weekAt(t) -> {key, start, end}, range(from, to) -> the weeks containing from..to, newest first }
 */
export function weekSchedule(tz, cadences, fixed = []) {
  const segs = [...cadences].sort((a, b) => a.from - b.from);
  const hard = [...new Set([...fixed, ...segs.slice(1).map((c) => c.from)])].sort((a, b) => a - b);
  const STUB = 3.5 * 86400e3; // shorter than half a week: joins the week before
  const nextHard = (t) => hard.find((x) => x > t) ?? Infinity;
  const prevHard = (t) => hard.findLast((x) => x <= t) ?? -Infinity; // a regular start at a fixed one is kept as fixed
  const keyOf = (t) => {
    const p = zonedParts(t, tz);
    return new Date(Date.UTC(p.y, p.m - 1, p.d + (p.h || p.mi ? 1 : 0))).toISOString().slice(0, 10);
  };
  /** Every week start in [lo, hi), sorted. */
  function starts(lo, hi) {
    const out = hard.filter((t) => t >= lo && t < hi);
    segs.forEach((c, i) => {
      const a = Math.max(lo, c.from), b = Math.min(hi, segs[i + 1]?.from ?? Infinity);
      if (!(a < b)) return;
      const p = zonedParts(a, tz);
      for (let d = p.d - ((p.wd - c.weekStartsOn + 7) % 7); ; d += 7) { // that weekday, on or before a's local date
        const t = zonedTime(p.y, p.m, d, c.startMinutes, tz);
        if (t >= b) break;
        if (t >= a && nextHard(t) - t >= STUB && t - prevHard(t) >= STUB) out.push(t);
      }
    });
    return [...new Set(out)].sort((x, y) => x - y);
  }
  // A week is under 14 days (a week plus a skipped stub at each end), so 15 days either side holds its start and end.
  function weekAt(t) {
    const list = starts(t - 15 * 86400e3, t + 15 * 86400e3);
    const i = list.findLastIndex((x) => x <= t);
    return { key: keyOf(list[i]), start: list[i], end: list[i + 1] };
  }
  function range(from, to) {
    const list = starts(weekAt(from).start, weekAt(to).end + 1);
    const weeks = [];
    for (let i = 0; i + 1 < list.length; i++) weeks.push({ key: keyOf(list[i]), start: list[i], end: list[i + 1] });
    return weeks.reverse();
  }
  return { weekAt, range };
}

// ---------------------------------------------------------------- weekly roll-up

function placementStats(list) {
  if (!list.length) return { games: 0, avg: null, top4: null, firsts: 0, eighths: 0 };
  const sum = list.reduce((s, p) => s + p, 0);
  return {
    games: list.length,
    avg: Math.round((sum / list.length) * 100) / 100,
    top4: Math.round((list.filter((p) => p <= 4).length / list.length) * 1000) / 10,
    firsts: list.filter((p) => p === 1).length,
    eighths: list.filter((p) => p === 8).length,
  };
}

function rankAt(snaps, t) {
  let found = null;
  for (const s of snaps) {
    if (s.t > t) break;
    found = s;
  }
  return found && found.tier ? { tier: found.tier, rank: found.rank, lp: found.lp } : null;
}

/**
 * @param snaps        player's snapshots sorted by t
 * @param transitions  from attributeLp
 * @param games        [{time, queue, placement}] all of the player's games
 * @param weeks        [{key, start, end}]
 * @param now          ms; caps "end of week" for the in-progress week
 * @param gameLp       Map<matchId, {delta, games}> from mergeLp. Weeks the rank checks don't
 *                     fully cover use the sum of per-game LP when every ranked game has one.
 * @param rankPoints   [{t, tier, rank, lp}] sorted by t: every known rank (rank checks + rank after each
 *                     game from tactics.tools); end-of-week rank is the latest one before the week ends.
 */
export function weeklySummary({ snaps, transitions, games, weeks, now, gameLp = new Map(), rankPoints = snaps }) {
  const trackedSince = snaps.length ? snaps[0].t : null;
  const out = {};
  for (const w of weeks) {
    const inWeek = (t) => t >= w.start && t < w.end;
    const ranked = games.filter((g) => g.queue === RANKED_QUEUE && inWeek(g.time));
    const other = games.filter((g) => g.queue !== RANKED_QUEUE && inWeek(g.time));

    let lp = null;
    const tracked = trackedSince != null && trackedSince < w.end;
    if (tracked) {
      lp = 0;
      for (const tr of transitions) {
        if (tr.dScore == null) continue;
        // Bucket by when the game ended if we know which game it was, else by poll time.
        const when = tr.attributed ? tr.matches.at(-1).time : tr.to;
        if (inWeek(when)) lp += tr.dScore;
      }
    }
    // Rank checks include decay, so they're preferred; per-game LP fills weeks they miss.
    let partial = tracked && trackedSince > w.start;
    let fromGames = false;
    if ((!tracked || partial) && ranked.length && ranked.every((g) => gameLp.get(g.id)?.games === 1)) {
      lp = ranked.reduce((sum, g) => sum + gameLp.get(g.id).delta, 0);
      partial = false;
      fromGames = true;
    }
    const endAt = Math.min(w.end - 1, now), endRank = rankAt(rankPoints, endAt);
    out[w.key] = {
      lp,
      partial,
      fromGames,
      ranked: placementStats(ranked.map((g) => g.placement)),
      otherGames: other.length,
      endRank,
      // known to be unranked at the week's end (e.g. after a new set's reset), as opposed to not tracked yet
      ...(endRank == null && rankPoints.some((s) => s.t <= endAt) ? { unranked: true } : {}),
    };
  }
  return out;
}
