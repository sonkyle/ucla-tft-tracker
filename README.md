# TFT Team Tracker

A website showing each player's ranked TFT match history and **net LP week by week**.
It runs free on GitHub: a scheduled GitHub Action checks the Riot API every ~15 minutes and
publishes a static site on GitHub Pages.

- **Team page:** team totals for the week and a leaderboard.
- **Recent games page:** every player's most recent games, newest first.
- **All 8 boards:** hover the button on any game to see everyone's tactician, level and board in a popup, plus their rank
  right after the game for games played since ranks started being saved. Click or tap to keep it open.
- **Player pages** (one tab per player in the header): that player's net LP and games for the selected week, plus their
  current and peak rank, a rank-over-time chart, net LP per week, and a week-by-week table. Only that player's results are shown.
  The week you're looking at carries over when you switch between the team page and player pages.

Want to see it before setting anything up? Run `npm run demo` and open the URL it prints (11 fake players).
It uses port 8080, or the next free port if 8080 is taken. Pick one with `node src/serve.js --demo --port 3000`.

## How LP is tracked (read this)

Riot's match API gives placements, comps and levels, but **no LP**. The only LP source is a player's
*current* rank. So the tracker saves a snapshot every time a player's rank or game count changes,
and matches each change to the game that caused it:

- The game count goes up by 1 between two checks and exactly one ranked game ended in that window → that game gets the exact LP change.
- Two games finish between checks (e.g. a delayed run) → the combined change is shown once, on the newer game.
- Weekly net LP = sum of all rank changes that week. Decay and other non-game changes are included.
- **A new set** resets everyone's rank. The tracker spots the reset (the player shows as unranked, or with fewer games
  played) and doesn't count it as lost LP. Weeks ending after it show "Unranked" until the player's first ranked games.
  The rank-over-time chart shows one set at a time: the set the selected week falls in. Grandmaster and Challenger
  cutoffs start over at Riot's minimums (200 and 500 LP), and switch to the polled estimates once those tiers have
  players. The estimates never show below the minimums.

**Per-game LP from tactics.tools and MetaTFT.** [tactics.tools](https://tactics.tools) records LP for each game and
lists it, by Riot match ID, on each player's public profile. [MetaTFT](https://www.metatft.com)'s public profile API
lists a player's games this set and their rank after each one (missing for a set's first 4 games, and now and then for
one game when two finish close together). Each poll asks tactics.tools, then MetaTFT for whatever tactics.tools
doesn't have, for players who have recent ranked games with no exact LP (at most once per player every 20 minutes
each), and saves the numbers and each game's rank before/after to `data/external-lp.json`. (tactics.tools stopped
updating at the end of Set 18, so in Set 19 these come from MetaTFT; in Dec 2026 its numbers matched our own exact
ones on all 1,090 games both had.) The build uses them for:
- games inside a combined change (any game it doesn't cover gets what's left of the total, which is exact when only one is left);
- weeks the rank checks don't fully cover (before tracking started), when every ranked game that week has a number.
  These weeks don't include decay.

- the rank-over-time chart: one point per game where a game's rank before and after are known (e.g. for a player
  added mid-week, from their first game on the site instead of the first rank check).

tactics.tools only lists about a player's last 50 games, and MetaTFT only the current set, so LP for older games still
shows "—". Set `"tacticsTools": false` or `"metatft": false` in `config.json` to turn either off.

**Filling a gap by hand.** If no source knows a player's rank at the end of some week, add it to that player in
`config.json`, keyed by the week's start date: `"endRanks": { "2026-10-21": "D3 26" }`. Short (`D3 26`, `GM 512`)
and long (`Diamond III 26 LP`) forms both work, and a hand-entered rank wins over computed ones. A rank for the week
before a player's first week on the site is their starting rank: their first week's net LP is then counted from it,
even if tracking started partway through that week. MetaTFT's profile API
(`api.metatft.com/public/profile/lookup_by_riotid/NA1/<name>/<tag>`) lists a player's rank after each game
(`ranked_rating_changes`, by number of games played), which is one place to look one up.

**Adding a player mid-season, or leaving one out of the team totals.** Two optional per-player settings in `config.json`,
each naming a week by its key (the week's first full day, e.g. `"2026-11-19"` for Week 9):
- `"firstWeek"`: the player shows up on the site from this week on. Their games from before it aren't fetched or shown,
  but their rank chart still starts at the beginning of the set where MetaTFT has their rank after each game.
- `"teamTotalsExcludedFrom"`: from this week on, the team page's totals (net LP, games, average, top 4 and 1st rate)
  leave the player out. They stay on the leaderboard, and earlier weeks are unchanged.

**Race to Master.** An optional `race` in `config.json` adds an event tab: the racers' Little Legends on a track from
Iron to a Master finish line, a card per racer (rank, LP left, race stats, recent placements and coaches), and a chart
of everyone's climb. Players are named by their `name` in config. `from` is when the race starts (a date means
midnight); only ranked games from then on count, or from a racer's rank reset if a new set starts later. The first to
reach Master wins. Remove `race` to take the tab away.

```json
"race": {
  "name": "Race to Masters",
  "from": "2026-12-02",
  "racers": [
    { "player": "Aliya", "coaches": ["Neil", "Andrew"] },
    { "player": "Vu", "coaches": ["Michael", "Edward"] }
  ]
}
```

**Trait, item and champion icons.** Each poll downloads icons (and in-game names) for any trait, item or champion
that doesn't have one yet from [Community Dragon](https://communitydragon.org) into `site/img/traits/`, `items/` and `units/`
(about once per set), so the site serves them itself. Anything Community Dragon doesn't list yet (say, a new set on its
first day) is looked up in Riot's [Data Dragon](https://developer.riotgames.com/docs/tft) instead. The lookup reads both
the current format and the one Riot announced for Set 19.1 (Dec 1, 2026), and it shrinks large images. Ids neither
source has are retried every 2 hours for their first 3 days, then daily. Run `node src/icons.js` to fetch them by hand.
Weeks run Monday 12am to Sunday 11:59pm Pacific time. You can change this in `config.json`.

## Setup

Requires Node 22+. There are no npm dependencies.

### 1. Riot API key
- **Testing:** the development key from https://developer.riotgames.com works but **expires every 24 hours**.
- **For the live site:** register a product on the developer portal and request a **Personal API Key**.
  It doesn't expire and has the same rate limits as a dev key, which is plenty for 11 players.
  Approval can take a few days.

### 2. Add the players
Edit `config.json`:

```json
{
  "teamName": "UCLA TFT",
  "platform": "na1",
  "timezone": "America/Los_Angeles",
  "weekStartsOn": 1,
  "trackFrom": "2026-09-01",
  "terms": [
    { "name": "Fall Quarter", "from": "2026-09-23",
      "weeks": [{ "from": "2026-12-06", "name": "Finals Week", "warning": true }] },
    { "name": "Winter Break", "from": "2026-12-13", "weekStartsOn": 0 },
    { "name": "Winter Quarter" }
  ],
  "players": [
    { "riotId": "SomeName#NA1", "name": "Display Name" }
  ]
}
```

`riotId` is the in-game `Name#TAG`. `trackFrom` sets how far back match history is backfilled
(use the current set's launch date). `terms` are the school's quarters and breaks, in order. Each one starts exactly
at its `from` (a date means midnight; `"2026-12-09 22:00"` also works) and numbers its weeks from 1 (Week 1, Week 2, …,
with the dates shown smaller). The site gets a menu above the week arrows for switching terms, and the arrows stay
inside the chosen term. A term with no `from` yet, or one that hasn't started, is listed as "Coming soon". Optional per term:
- `weekStartsOn` / `weekStartsAt`: from this term on, weeks start on that weekday and time (time defaults to `"00:00"`).
  Later terms keep it unless they set their own.
- `weeks`: extra week starts, each at its `from`, e.g. `{ "from": "2026-12-02" }`. With a `name` the week is shown by
  that name instead of "Week N". `"warning": true` puts warning signs on both sides of the name in the week selector.

A fixed start (a term, an extra week, a change of start day) never leaves a stub week. A regular weekly start less
than half a week before or after it is skipped, and that stretch joins the neighboring week. For example, with
Wednesday-night weeks and finals fixed to start Wednesday Dec 2 at midnight, the 10pm start that day is skipped, and
so is the one 3 days before winter break starts Sunday Dec 13. Finals runs Dec 2 – 12. A stretch of half a week or
more stays its own (short) week.
Without `terms`, an older setting still works: `"weekOne": "2026-09-23"` numbers every week from that date, with no
menu. Leave both out to label weeks by date only. `weekStartsOn`: 0 = Sunday, 1 = Monday.
`weekStartsAt` (optional, default `"00:00"`) is the time of day the week starts, e.g. `"22:00"` for after a Wednesday
night meeting. A week that starts late in a day is named after its first full day, so Wednesday 22:00 weeks are named by
their Thursday. `weekStartsAtFrom` (optional) is the first start day that time applies to; earlier weeks keep starting
at midnight, and the last of them runs on until the new start time.

### 3. Run locally
```sh
cp .env.example .env          # then paste your key into .env
npm run update                # poll Riot + build the site data
npm run serve                 # prints the local URL (8080, or the next free port)
```
The first run backfills match history, which can take a while: about 100 matches per 2 minutes at
personal-key rate limits. Each run fetches at most 400 matches, so a large backfill finishes over
several runs. Use `node src/poll.js --max-matches 5000` to do it all at once.

### 4. Put it online (GitHub Pages)
1. Create a GitHub repo for this folder and push it.
2. Repo **Settings → Secrets and variables → Actions → New repository secret**: name `RIOT_API_KEY`, value = your key.
3. Repo **Settings → Pages → Source: GitHub Actions**.
4. **Actions → "Update data & deploy site" → Run workflow** once. After that it's meant to run every 15 minutes on its own.

The site will be at `https://<user-or-org>.github.io/<repo>/`. The workflow commits only when the data changed, but
redeploys after every check so the site's "Last updated X minutes ago" stays current.

**If the scheduled runs never start.** GitHub's built-in schedule is best-effort, and for some repos it never fires. The fix
is a free outside timer that starts the workflow through GitHub's API every 15 minutes. This repo uses
[cron-job.org](https://cron-job.org):
- Make a fine-grained token (GitHub **Settings → Developer settings → Fine-grained tokens**) for this repo only, with
  **Actions: Read and write**.
- Create a cron job: `POST https://api.github.com/repos/<owner>/<repo>/actions/workflows/update.yml/dispatches` every
  15 minutes, with headers `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`,
  `Content-Type: application/json` and body `{"ref":"main"}`. A test run should return 204.
- When the token expires (GitHub emails you first), regenerate it and paste the new one into the cron job.

### 5. "Check for new games" button (optional)
A refresh button in the site's header lets anyone start an update instead of waiting for the next 15-minute check.
The new data is usually live in under a minute, and the page redraws itself. Starting an update needs a GitHub
token, which can't go in a public page, so a small free Cloudflare Worker ([worker/update-button.js](worker/update-button.js))
holds it and starts the workflow, at most once every 2 minutes and never while an update is already running.
1. Make another fine-grained token like the one above (this repo only, **Actions: Read and write**).
2. In the [Cloudflare dashboard](https://dash.cloudflare.com) (free account): **Workers & Pages → Create → Create Worker**,
   name it (e.g. `tft-update`), **Deploy**, then **Edit code**: replace everything with `worker/update-button.js` and **Deploy**.
   If your repo or site address isn't `sonkyle/ucla-tft-tracker`, change `REPO` and `SITE_ORIGINS` at the top first.
3. The worker's **Settings → Variables and Secrets → Add**: type **Secret**, name `GITHUB_TOKEN`, value = the token.
4. Add the worker's address to `config.json` (`"updateUrl": "https://tft-update.<you>.workers.dev"`) and push.
   The button appears once that deploy finishes.

Notes:
- If the key expires or is wrong, the workflow fails and GitHub emails you. Update the secret and it recovers.
  LP for games played while it was down will show as combined totals or "LP n/a".
- GitHub turns off scheduled workflows after 60 days with no repo activity, e.g. a long break between sets.
  Re-enable it from the Actions tab.

## Project layout
```
config.json          players + settings
worker/              Cloudflare Worker for the "Check for new games" button
src/poll.js          one polling pass: rank snapshots + new matches -> data/
src/build.js         data/ -> site/data/ (LP attribution, weekly roll-ups)
src/stats.js         ladder math, week math, LP attribution (unit-tested)
src/riot.js          Riot API client (rate limits, retries)
src/tactics.js       per-game LP from tactics.tools profiles
src/metatft.js       per-game LP and rank from MetaTFT's profile API (for games tactics.tools doesn't have)
src/icons.js         trait/item/champion icons + names from Community Dragon (Data Dragon as backup) -> site/img/
data/                stored snapshots and trimmed match data (committed)
site/                the static website (index.html, app.js, style.css, data/)
test/                npm test
```

Removing a player from `config.json` hides them from the site but keeps their data. Adding a player backfills their history on the next run.

---
This site isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in
producing or managing Riot Games properties. Riot Games and all associated properties are trademarks or registered
trademarks of Riot Games, Inc.
