import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMetaTftProfile } from '../src/metatft.js';

const rank = (n, text, at, set = 'TFTSet19') => ({ num_games: n, rating_text: text, created_timestamp: at, tft_set_name: set, queue_id: 1100 });
const game = (id, t, { set = 'TFTSet19', queue = 1100 } = {}) => ({ riot_match_id: id, match_timestamp: t, tft_set: set, queue_id: queue });

test('MetaTFT: the Nth ranked game of the set gets the rank after N-1 and N games', () => {
  const profile = {
    ranked_rating_changes: [
      rank(3, 'EMERALD I 90 LP', '2026-12-12T01:00:00'),
      rank(1, 'EMERALD I 40 LP', '2026-12-11T01:00:00'),
      rank(2, 'EMERALD I 60 LP', '2026-12-11T02:00:00'),
      rank(4, 'DIAMOND IV 15 LP', '2026-12-12T02:00:00'),
      rank(50, 'MASTER I 10 LP', '2026-11-30T00:00:00', 'TFTSet18'), // last set's: ignored
    ],
    matches: [game('G3', 300), game('G1', 100), game('N1', 150, { queue: 1090 }), game('G2', 200), game('G4', 400)],
  };
  const { games, ranks, times } = parseMetaTftProfile(profile);
  assert.deepEqual(games, { G2: 20, G3: 30, G4: 25 }); // G1 has no rank before it; E1 90 -> D4 15 is +25
  assert.deepEqual(ranks.G4, { before: ['EMERALD', 'I', 90], after: ['DIAMOND', 'IV', 15] });
  assert.deepEqual(times, { G2: 200, G3: 300, G4: 400 }); // when each ended, for the rank chart
});

test('MetaTFT: games around a missing rank are left out', () => {
  const profile = {
    ranked_rating_changes: [rank(1, 'GOLD I 0 LP', 'a'), rank(2, 'GOLD I 30 LP', 'b'), rank(4, 'GOLD I 50 LP', 'c')],
    matches: [game('G1', 1), game('G2', 2), game('G3', 3), game('G4', 4)],
  };
  assert.deepEqual(parseMetaTftProfile(profile).games, { G2: 30 }); // G3 and G4 share the 2 -> 4 change
});

test('MetaTFT: nothing is used when its game list and its count disagree', () => {
  const profile = {
    ranked_rating_changes: [rank(1, 'GOLD I 0 LP', 'a'), rank(2, 'GOLD I 30 LP', 'b'), rank(3, 'GOLD I 50 LP', 'c')],
    matches: [game('G1', 1), game('G3', 3)], // a game is missing, so G3 can't be matched to a count
  };
  assert.deepEqual(parseMetaTftProfile(profile), { games: {}, ranks: {}, times: {} });
  assert.equal(parseMetaTftProfile({ error: 'not found' }), null);
});
