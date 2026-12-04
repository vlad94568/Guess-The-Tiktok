// node --test test/
//
// No framework, no npm install — the built-in runner and node:assert/strict only.
// Every test that touches randomness passes a seeded PRNG, so nothing here is flaky.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  generateRounds,
  scoreRound,
  voteProgress,
  leaderboard,
  scoringMode,
  SCORING,
} from '../docs/js/game.js';

// --- seeded PRNG (mulberry32) ---------------------------------------------
function seeded(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pool = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

/** Longest run of the same owner, and count of adjacent repeats. */
function adjacentRepeats(rounds) {
  let n = 0;
  for (let i = 1; i < rounds.length; i++) {
    if (rounds[i].ownerUid === rounds[i - 1].ownerUid) n++;
  }
  return n;
}

function ownerCounts(rounds) {
  const m = new Map();
  for (const r of rounds) m.set(r.ownerUid, (m.get(r.ownerUid) || 0) + 1);
  return m;
}

// ===========================================================================
// 1. ambiguous videos
// ===========================================================================

test('a videoId in two pools is excluded entirely and reported', () => {
  const res = generateRounds(
    {
      pools: {
        alice: ['shared1', 'a1', 'a2'],
        bob: ['shared1', 'b1'],
        cara: ['c1'],
      },
      roundCount: 10,
    },
    seeded(1)
  );

  assert.deepEqual(res.droppedAmbiguous, ['shared1']);
  assert.ok(
    res.rounds.every((r) => r.videoId !== 'shared1'),
    'shared1 must never appear in a round'
  );
  // Usable: alice a1+a2, bob b1, cara c1. Equal shares means 1 each, not 2+1+1.
  assert.equal(res.rounds.length, 3);
  assert.deepEqual([...ownerCounts(res.rounds).values()], [1, 1, 1]);
});

test('a video shared by three pools is dropped, and a player left with nothing is not an eligible owner', () => {
  const res = generateRounds(
    {
      pools: {
        alice: ['x', 'a1'],
        bob: ['x', 'b1'],
        cara: ['x'], // cara's only video is ambiguous -> cara can never own
      },
      roundCount: 5,
    },
    seeded(7)
  );

  assert.deepEqual(res.droppedAmbiguous, ['x']);
  assert.deepEqual([...res.eligibleOwners].sort(), ['alice', 'bob']);
  assert.ok(!res.rounds.some((r) => r.ownerUid === 'cara'));
});

test('a duplicate videoId inside one players own pool is not treated as ambiguous', () => {
  const res = generateRounds(
    { pools: { alice: ['a1', 'a1', 'a2'] }, roundCount: 5 },
    seeded(3)
  );

  assert.deepEqual(res.droppedAmbiguous, []);
  assert.equal(res.rounds.length, 2);
  assert.deepEqual([...res.rounds.map((r) => r.videoId)].sort(), ['a1', 'a2']);
});

// ===========================================================================
// 2. no videoId repeats
// ===========================================================================

test('no videoId appears in two rounds', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const res = generateRounds(
      {
        pools: {
          alice: pool('a', 6),
          bob: pool('b', 6),
          cara: pool('c', 6),
          dan: pool('d', 6),
        },
        roundCount: 24,
      },
      seeded(seed)
    );
    const ids = res.rounds.map((r) => r.videoId);
    assert.equal(new Set(ids).size, ids.length, `seed ${seed} produced a duplicate video`);
    assert.equal(ids.length, 24);
  }
});

test('a videoId is always owned by the player whose pool it came from', () => {
  const pools = { alice: pool('a', 4), bob: pool('b', 4), cara: pool('c', 4) };
  const res = generateRounds({ pools, roundCount: 12 }, seeded(99));
  for (const r of res.rounds) {
    assert.ok(
      pools[r.ownerUid].includes(r.videoId),
      `${r.videoId} attributed to ${r.ownerUid} who does not own it`
    );
  }
});

// ===========================================================================
// 3. owner balance
// ===========================================================================

test('every eligible owner owns exactly the same number of rounds', () => {
  const shapes = [
    { pools: { a: pool('a', 20), b: pool('b', 20), c: pool('c', 20) }, roundCount: 10 },
    { pools: { a: pool('a', 20), b: pool('b', 7), c: pool('c', 50) }, roundCount: 30 },
    { pools: { a: pool('a', 3), b: pool('b', 99) }, roundCount: 50 },
    { pools: { a: pool('a', 6), b: pool('b', 6), c: pool('c', 6), d: pool('d', 6) }, roundCount: 7 },
    { pools: { a: pool('a', 9) }, roundCount: 4 },
  ];

  for (const shape of shapes) {
    for (let seed = 1; seed <= 15; seed++) {
      const res = generateRounds(shape, seeded(seed));
      const counts = [...ownerCounts(res.rounds).values()];
      assert.equal(counts.length, res.eligibleOwners.length, 'every eligible owner must appear');
      assert.equal(
        new Set(counts).size,
        1,
        `seed ${seed}: uneven owner counts ${counts.join(',')} for ${JSON.stringify(shape.pools && Object.keys(shape.pools))}`
      );
      assert.equal(counts[0], res.perOwner);
      assert.equal(res.rounds.length, res.perOwner * res.eligibleOwners.length);
    }
  }
});

test('more players than requested rounds still gives everyone exactly one round', () => {
  // floor(3 / 5) is 0, which would mean no game at all. Overshoot instead of going
  // unequal or empty.
  const pools = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((u) => [u, pool(u, 4)]));
  const res = generateRounds({ pools, roundCount: 3 }, seeded(5));

  assert.equal(res.perOwner, 1);
  assert.equal(res.rounds.length, 5);
  assert.equal(res.requested, 3);
  assert.equal(res.clamped, false, 'longer than requested is not clamping');
  assert.equal(
    res.message,
    "Playing 5 rounds instead of 3 — one each for 5 players, so everyone's videos come up the same number of times"
  );
});

test('the smallest pool caps everybody, so nobody owns more rounds than anyone else', () => {
  // bob has 1 usable video. Alice and cara have 10 each, but taking more would hand them
  // extra rounds bob cannot match — and the owner of a round cannot score in it.
  const res = generateRounds(
    { pools: { alice: pool('a', 10), bob: ['b1'], cara: pool('c', 10) }, roundCount: 9 },
    seeded(11)
  );

  const counts = ownerCounts(res.rounds);
  assert.equal(res.perOwner, 1);
  assert.equal(res.rounds.length, 3);
  assert.equal(counts.get('alice'), 1);
  assert.equal(counts.get('bob'), 1);
  assert.equal(counts.get('cara'), 1);
  assert.equal(
    res.message,
    'Only 3 rounds available — 1 round each for 3 players, capped by the smallest pool (1 video)'
  );
});

test('with equal pools, owner counts differ by at most 1', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const res = generateRounds(
      {
        pools: {
          alice: pool('a', 5),
          bob: pool('b', 5),
          cara: pool('c', 5),
          dan: pool('d', 5),
        },
        roundCount: 10,
      },
      seeded(seed)
    );

    const counts = [...ownerCounts(res.rounds).values()];
    assert.equal(counts.length, 4, `seed ${seed}: every player should own a round`);
    assert.ok(
      Math.max(...counts) - Math.min(...counts) <= 1,
      `seed ${seed}: unbalanced owners ${counts.join(',')}`
    );
  }
});

test('the round total is always a multiple of the number of eligible owners', () => {
  for (let owners = 1; owners <= 6; owners++) {
    for (const roundCount of [1, 5, 10, 17, 50]) {
      const pools = Object.fromEntries(
        Array.from({ length: owners }, (_, i) => [`p${i}`, pool(`p${i}v`, 60)])
      );
      const res = generateRounds({ pools, roundCount }, seeded(owners * 100 + roundCount));
      assert.equal(res.rounds.length % owners, 0, `${owners} owners, ${roundCount} requested`);
      assert.ok(res.rounds.length > 0, 'a playable game must never end up with zero rounds');
    }
  }
});

// ===========================================================================
// 4. owner ORDER is unpredictable (balance is handled by the quota step)
// ===========================================================================

test('owner order is not a fixed rotation — two players do not strictly alternate', () => {
  // The old "most-owed, never twice in a row" rule produced A,B,A,B,A,B for two
  // players, which the room works out by round three. Across many seeds at least some
  // games must break strict alternation, or the game is guessable.
  let gamesWithARepeat = 0;
  const runs = 40;
  for (let seed = 1; seed <= runs; seed++) {
    const res = generateRounds(
      { pools: { alice: pool('a', 6), bob: pool('b', 6) }, roundCount: 10 },
      seeded(seed)
    );
    assert.equal(res.rounds.length, 10);
    if (adjacentRepeats(res.rounds) > 0) gamesWithARepeat++;
  }
  // With a fair shuffle this is overwhelmingly likely; a fixed rotation gives exactly 0.
  assert.ok(
    gamesWithARepeat > runs * 0.5,
    `expected most 2-player games to break alternation, got ${gamesWithARepeat}/${runs}`
  );
});

test('randomised order still keeps owner counts balanced', () => {
  // Randomising the order must not disturb the quotas decided in step 3.
  for (let seed = 1; seed <= 25; seed++) {
    const res = generateRounds(
      { pools: { alice: pool('a', 5), bob: pool('b', 5), cara: pool('c', 5) }, roundCount: 12 },
      seeded(seed)
    );
    const counts = [...ownerCounts(res.rounds).values()];
    assert.equal(res.rounds.length, 12);
    assert.ok(
      Math.max(...counts) - Math.min(...counts) <= 1,
      `seed ${seed}: unbalanced ${JSON.stringify([...ownerCounts(res.rounds)])}`
    );
  }
});

test('the owner sequence differs between seeds', () => {
  const seq = (seed) =>
    generateRounds(
      { pools: { alice: pool('a', 6), bob: pool('b', 6), cara: pool('c', 6) }, roundCount: 12 },
      seeded(seed)
    )
      .rounds.map((r) => r.ownerUid)
      .join(',');

  const seen = new Set([seq(1), seq(2), seq(3), seq(4), seq(5)]);
  assert.ok(seen.size >= 4, `orders barely vary across seeds: ${[...seen].join(' | ')}`);
});

test('a single eligible owner still produces rounds (repeats unavoidable)', () => {
  const res = generateRounds({ pools: { alice: pool('a', 3) } }, seeded(2));
  // roundCount omitted -> 0 requested
  assert.deepEqual(res.rounds, []);

  const res2 = generateRounds({ pools: { alice: pool('a', 3) }, roundCount: 3 }, seeded(2));
  assert.equal(res2.rounds.length, 3);
  assert.ok(res2.rounds.every((r) => r.ownerUid === 'alice'));
});

// ===========================================================================
// 5. clamping + message
// ===========================================================================

test('requesting 10 rounds when the smallest pool holds 1 video yields 1 round each', () => {
  const res = generateRounds(
    {
      pools: {
        alice: ['a1', 'a2'],
        bob: ['b1', 'b2'],
        cara: ['c1'],
        dan: ['d1'],
      },
      roundCount: 10,
    },
    seeded(4)
  );

  // 4 owners, and cara/dan have 1 video each, so everybody owns 1 round.
  assert.equal(res.requested, 10);
  assert.equal(res.available, 4);
  assert.equal(res.rounds.length, 4);
  assert.equal(res.clamped, true);
  assert.equal(
    res.message,
    'Only 4 rounds available — 1 round each for 4 players, capped by the smallest pool (1 video)'
  );
  assert.ok(res.message.includes('—'), 'must use an em dash');
});

test('not clamped means message is null', () => {
  const res = generateRounds(
    { pools: { alice: pool('a', 5), bob: pool('b', 5) }, roundCount: 6 },
    seeded(8)
  );
  assert.equal(res.clamped, false);
  assert.equal(res.message, null);
  assert.equal(res.available, 6);
  assert.equal(res.requested, 6);
});

test('exactly enough videos is not clamped', () => {
  const res = generateRounds(
    { pools: { alice: ['a1', 'a2'], bob: ['b1', 'b2'] }, roundCount: 4 },
    seeded(8)
  );
  assert.equal(res.clamped, false);
  assert.equal(res.message, null);
});

test('message pluralises correctly for a single round and a single player', () => {
  const res = generateRounds({ pools: { alice: ['a1'] }, roundCount: 5 }, seeded(6));
  assert.equal(
    res.message,
    'Only 1 round available — 1 round each for 1 player, capped by the smallest pool (1 video)'
  );
});

test('no usable videos at all reports zero rounds', () => {
  const res = generateRounds(
    { pools: { alice: ['x'], bob: ['x'] }, roundCount: 5 },
    seeded(6)
  );
  assert.deepEqual(res.rounds, []);
  assert.deepEqual(res.eligibleOwners, []);
  assert.deepEqual(res.droppedAmbiguous, ['x']);
  assert.equal(res.clamped, true);
  assert.equal(res.message, 'Only 0 rounds available — 0 players had usable videos');
});

// ===========================================================================
// 6. never a null owner
// ===========================================================================

test('never emits a round with a null/undefined ownerUid or videoId, even with empty pools', () => {
  const cases = [
    { alice: [], bob: [], cara: [] },
    { alice: [], bob: ['b1', 'b2'], cara: [] },
    { alice: ['x'], bob: ['x'], cara: [] },
    { alice: pool('a', 3), bob: [], cara: ['c1'], dan: [] },
    { alice: null, bob: ['b1'], cara: undefined },
  ];

  for (const pools of cases) {
    for (let seed = 1; seed <= 10; seed++) {
      const res = generateRounds({ pools, roundCount: 12 }, seeded(seed));
      for (const r of res.rounds) {
        assert.equal(typeof r.ownerUid, 'string');
        assert.ok(r.ownerUid.length > 0);
        assert.equal(typeof r.videoId, 'string');
        assert.ok(r.videoId.length > 0);
      }
      assert.equal(res.available, res.rounds.length);
      // a player with an empty pool is never an eligible owner
      assert.ok(res.eligibleOwners.every((uid) => res.eligibleOwners.indexOf(uid) >= 0));
      for (const uid of Object.keys(pools)) {
        const usable = Array.isArray(pools[uid]) ? pools[uid].length : 0;
        if (usable === 0) assert.ok(!res.eligibleOwners.includes(uid));
      }
    }
  }
});

// ===========================================================================
// 7 + 8. determinism and real shuffling
// ===========================================================================

test('same seeded rng + same input produces identical output', () => {
  const pools = {
    alice: pool('a', 7),
    bob: pool('b', 7),
    cara: pool('c', 7),
    dan: pool('d', 7),
  };
  const a = generateRounds({ pools, roundCount: 15 }, seeded(1234));
  const b = generateRounds({ pools, roundCount: 15 }, seeded(1234));
  assert.deepEqual(a, b);

  // and it is stable across many seeds, not just one
  for (let seed = 1; seed <= 10; seed++) {
    assert.deepEqual(
      generateRounds({ pools, roundCount: 15 }, seeded(seed)),
      generateRounds({ pools, roundCount: 15 }, seeded(seed))
    );
  }
});

test('different seeds pick different videos out of a players pool (the shuffle really happens)', () => {
  const pools = { alice: pool('a', 12), bob: pool('b', 12) };
  const selections = new Set();
  for (let seed = 1; seed <= 20; seed++) {
    const res = generateRounds({ pools, roundCount: 4 }, seeded(seed));
    const alices = res.rounds
      .filter((r) => r.ownerUid === 'alice')
      .map((r) => r.videoId)
      .sort()
      .join(',');
    selections.add(alices);
  }
  assert.ok(
    selections.size > 1,
    `alice always yielded the same videos across seeds: ${[...selections]}`
  );
});

test('different seeds produce different round orderings', () => {
  const pools = { alice: pool('a', 5), bob: pool('b', 5), cara: pool('c', 5) };
  const orders = new Set();
  for (let seed = 1; seed <= 20; seed++) {
    const res = generateRounds({ pools, roundCount: 9 }, seeded(seed));
    orders.add(res.rounds.map((r) => `${r.ownerUid}:${r.videoId}`).join('|'));
  }
  assert.ok(orders.size > 1, 'round order never changed across seeds');
});

test('generateRounds does not mutate the pools it was given', () => {
  const pools = { alice: pool('a', 4), bob: pool('b', 4) };
  const snapshot = JSON.parse(JSON.stringify(pools));
  generateRounds({ pools, roundCount: 8 }, seeded(77));
  assert.deepEqual(pools, snapshot);
});

test('defaults to Math.random when no rng is passed', () => {
  const res = generateRounds({
    pools: { alice: pool('a', 3), bob: pool('b', 3) },
    roundCount: 4,
  });
  assert.equal(res.rounds.length, 4);
  assert.equal(new Set(res.rounds.map((r) => r.videoId)).size, 4);
});

// ===========================================================================
// 9. scoreRound
// ===========================================================================

test('scoreRound awards exactly the voters who matched ownerUid', () => {
  const votes = { bob: 'alice', cara: 'dan', dan: 'alice', eve: 'bob' };
  const { correct, incorrect } = scoreRound(votes, 'alice');
  assert.deepEqual(correct.sort(), ['bob', 'dan']);
  assert.deepEqual(incorrect.sort(), ['cara', 'eve']);
});

test('scoreRound ignores the owner even if a vote somehow landed in their slot', () => {
  const { correct, incorrect } = scoreRound({ alice: 'alice', bob: 'alice' }, 'alice');
  assert.deepEqual(correct, ['bob']);
  assert.deepEqual(incorrect, []);
});

test('scoreRound handles no votes and missing vote objects', () => {
  const empty = { correct: [], incorrect: [], awards: [], points: {} };
  assert.deepEqual(scoreRound({}, 'alice'), empty);
  assert.deepEqual(scoreRound(null, 'alice'), empty);
  assert.deepEqual(scoreRound(undefined, 'alice'), empty);
});

test('scoreRound with nobody correct', () => {
  const { correct, incorrect, awards } = scoreRound({ bob: 'cara', cara: 'bob' }, 'alice');
  assert.deepEqual(correct, []);
  assert.deepEqual(incorrect.sort(), ['bob', 'cara']);
  assert.deepEqual(awards, [], 'a wrong answer is worth nothing');
});

// ===========================================================================
// 9b. scoreRound — PLACEMENT SCORING
// ===========================================================================

/** A vote in the current shape: a guess plus the server time it landed. */
const at = (guess, ms) => ({ guess, at: ms });

test('placement pays by submission order, ladder sized by eligible voters', () => {
  // 6 players, alice owns the round -> 5 eligible voters, all correct.
  const players = ['alice', 'bob', 'cara', 'dan', 'eve', 'fred'];
  const votes = {
    dan: at('alice', 300),
    bob: at('alice', 100),
    fred: at('alice', 500),
    cara: at('alice', 200),
    eve: at('alice', 400),
  };

  const { awards, points } = scoreRound(votes, 'alice', players);
  assert.deepEqual(
    awards.map((a) => [a.uid, a.place, a.points]),
    [
      ['bob', 1, 5],
      ['cara', 2, 4],
      ['dan', 3, 3],
      ['eve', 4, 2],
      ['fred', 5, 1],
    ]
  );
  assert.equal(points.bob, 5);
  assert.equal(points.fred, 1);
});

test('a lone correct answer is worth the maximum, not the minimum', () => {
  // The ladder is sized by who COULD have answered, so a round only one person gets right
  // pays that person top marks. Sizing it by the number of correct voters would pay 1.
  const players = ['alice', 'bob', 'cara', 'dan', 'eve', 'fred'];
  const votes = {
    bob: at('cara', 100),
    cara: at('dan', 150),
    dan: at('alice', 900),
    eve: at('bob', 200),
    fred: at('bob', 250),
  };
  const { awards } = scoreRound(votes, 'alice', players);
  assert.deepEqual(awards, [{ uid: 'dan', place: 1, points: 5 }]);
});

test('being slow costs nothing when the people ahead of you were wrong', () => {
  const players = ['alice', 'bob', 'cara', 'dan'];
  // bob and cara answered first but got it wrong; dan is last overall, first correct.
  const votes = { bob: at('cara', 10), cara: at('bob', 20), dan: at('alice', 990) };
  const { awards } = scoreRound(votes, 'alice', players);
  assert.deepEqual(awards, [{ uid: 'dan', place: 1, points: 3 }]);
});

test('placement ties break on uid so every screen agrees', () => {
  const players = ['alice', 'bob', 'cara'];
  const sameMs = { cara: at('alice', 500), bob: at('alice', 500) };
  const a = scoreRound(sameMs, 'alice', players);
  const b = scoreRound({ bob: at('alice', 500), cara: at('alice', 500) }, 'alice', players);
  assert.deepEqual(a.awards, b.awards, 'key order must not change the result');
  assert.deepEqual(
    a.awards.map((x) => x.uid),
    ['bob', 'cara']
  );
});

test('votes with no timestamp sort last, never first', () => {
  // The old bare-string shape carries no time. Treating a missing stamp as 0 would hand
  // the top of the ladder to whoever voted before the upgrade landed.
  const players = ['alice', 'bob', 'cara'];
  const { awards } = scoreRound({ bob: 'alice', cara: at('alice', 800) }, 'alice', players);
  assert.deepEqual(
    awards.map((x) => [x.uid, x.place]),
    [
      ['cara', 1],
      ['bob', 2],
    ]
  );
});

test('scoreRound reads both vote shapes', () => {
  const mixed = { bob: 'alice', cara: at('alice', 5), dan: at('bob', 5), eve: 'cara' };
  const { correct, incorrect } = scoreRound(mixed, 'alice', ['alice', 'bob', 'cara', 'dan', 'eve']);
  assert.deepEqual(correct.slice().sort(), ['bob', 'cara']);
  assert.deepEqual(incorrect.slice().sort(), ['dan', 'eve']);
});

test('points never drop below 1, however many voted', () => {
  // More correct voters than the eligible count can only happen if the roster shrank
  // mid-round, but a correct answer must still be worth something.
  const { awards } = scoreRound(
    { bob: at('alice', 1), cara: at('alice', 2), dan: at('alice', 3) },
    'alice',
    ['alice', 'bob']
  );
  assert.deepEqual(
    awards.map((a) => a.points),
    [3, 2, 1]
  );
  assert.ok(
    awards.every((a) => a.points >= 1),
    'every correct answer scores at least 1'
  );
});

// --- flat scoring, and the room setting that selects it ---------------------

test('scoringMode: only an explicit "placement" turns the race on', () => {
  assert.equal(scoringMode({ scoring: 'placement' }), SCORING.PLACEMENT);
  assert.equal(scoringMode({ scoring: 'flat' }), SCORING.FLAT);
  // A room from before the setting existed was played as flat +1 and must stay that way.
  assert.equal(scoringMode({}), SCORING.FLAT, 'a room with no setting is flat');
  assert.equal(scoringMode(null), SCORING.FLAT);
  assert.equal(scoringMode(undefined), SCORING.FLAT);
  assert.equal(scoringMode({ scoring: 'nonsense' }), SCORING.FLAT, 'a junk value is flat');
});

test('flat scoring pays 1 per correct answer regardless of order', () => {
  const players = ['alice', 'bob', 'cara', 'dan', 'eve', 'fred'];
  const votes = {
    bob: at('alice', 100),
    cara: at('alice', 200),
    dan: at('alice', 300),
    eve: at('bob', 400),
    fred: at('alice', 500),
  };

  const { awards, points } = scoreRound(votes, 'alice', players, SCORING.FLAT);
  assert.deepEqual(
    awards.map((a) => a.points),
    [1, 1, 1, 1],
    'speed buys nothing in a flat game'
  );
  assert.deepEqual(points, { bob: 1, cara: 1, dan: 1, fred: 1 });
  assert.equal(points.eve, undefined, 'a wrong answer still scores nothing');
});

test('flat scoring still reports the order, it just does not pay for it', () => {
  // `place` stays populated so the reveal screens are free to mention it; only the points
  // differ between the two modes.
  const players = ['alice', 'bob', 'cara'];
  const votes = { cara: at('alice', 900), bob: at('alice', 100) };
  const { awards } = scoreRound(votes, 'alice', players, SCORING.FLAT);
  assert.deepEqual(awards, [
    { uid: 'bob', place: 1, points: 1 },
    { uid: 'cara', place: 2, points: 1 },
  ]);
});

test('the two modes agree on who was right and disagree only on points', () => {
  const players = ['alice', 'bob', 'cara', 'dan'];
  const votes = { bob: at('alice', 10), cara: at('alice', 20), dan: at('bob', 30) };

  const race = scoreRound(votes, 'alice', players, SCORING.PLACEMENT);
  const flat = scoreRound(votes, 'alice', players, SCORING.FLAT);

  assert.deepEqual(race.correct, flat.correct);
  assert.deepEqual(race.incorrect, flat.incorrect);
  assert.deepEqual(
    race.awards.map((a) => a.place),
    flat.awards.map((a) => a.place)
  );
  assert.deepEqual(
    race.awards.map((a) => a.points),
    [3, 2]
  );
  assert.deepEqual(
    flat.awards.map((a) => a.points),
    [1, 1]
  );
});

test('the owner never scores their own round even with a timestamped vote', () => {
  const { awards } = scoreRound({ alice: at('alice', 1), bob: at('alice', 2) }, 'alice', [
    'alice',
    'bob',
  ]);
  assert.deepEqual(awards, [{ uid: 'bob', place: 1, points: 1 }]);
});

// ===========================================================================
// 10. voteProgress
// ===========================================================================

test('voteProgress excludes the owner and reports allVoted correctly', () => {
  const players = ['alice', 'bob', 'cara', 'dan'];

  const partial = voteProgress(players, 'alice', { bob: 'cara' });
  assert.deepEqual(partial.eligible, ['bob', 'cara', 'dan']);
  assert.ok(!partial.eligible.includes('alice'));
  assert.deepEqual(partial.voted, ['bob']);
  assert.deepEqual(partial.pending, ['cara', 'dan']);
  assert.equal(partial.allVoted, false);

  const full = voteProgress(players, 'alice', { bob: 'cara', cara: 'alice', dan: 'bob' });
  assert.deepEqual(full.pending, []);
  assert.equal(full.allVoted, true);
  assert.equal(full.voted.length, 3);
});

test('voteProgress ignores a stray vote from the owner when deciding allVoted', () => {
  const res = voteProgress(['alice', 'bob'], 'alice', { alice: 'bob' });
  assert.deepEqual(res.eligible, ['bob']);
  assert.deepEqual(res.pending, ['bob']);
  assert.equal(res.allVoted, false);
});

test('voteProgress counts a player whose scrape failed as an eligible voter', () => {
  // cara had poolStatus !== 'ok' so she can never own a round, but she still votes.
  const res = voteProgress(['alice', 'bob', 'cara'], 'alice', { bob: 'cara' });
  assert.ok(res.eligible.includes('cara'));
  assert.deepEqual(res.pending, ['cara']);
  assert.equal(res.allVoted, false);
});

test('voteProgress with the owner as the only player has nobody left to wait for', () => {
  const res = voteProgress(['alice'], 'alice', {});
  assert.deepEqual(res.eligible, []);
  assert.deepEqual(res.pending, []);
  assert.equal(res.allVoted, true);
});

test('voteProgress tolerates duplicate uids, empty vote values and missing input', () => {
  const dup = voteProgress(['bob', 'bob', 'alice'], 'alice', { bob: '' });
  assert.deepEqual(dup.eligible, ['bob']);
  assert.deepEqual(dup.pending, ['bob'], 'an empty-string vote is not a vote');

  const none = voteProgress(undefined, 'alice', undefined);
  assert.deepEqual(none.eligible, []);
  assert.equal(none.allVoted, true);
});

// ===========================================================================
// 11. leaderboard
// ===========================================================================

test('leaderboard sorts descending and handles ties', () => {
  const board = leaderboard({
    u1: { name: 'Alice', score: 3 },
    u2: { name: 'Bob', score: 5 },
    u3: { name: 'Cara', score: 3 },
    u4: { name: 'Dan', score: 0 },
  });

  assert.deepEqual(
    board.map((r) => [r.name, r.score, r.rank]),
    [
      ['Bob', 5, 1],
      ['Alice', 3, 2],
      ['Cara', 3, 2],
      ['Dan', 0, 4],
    ]
  );
});

test('leaderboard defaults a missing score to 0 and is stable for ties', () => {
  const board = leaderboard({
    u2: { name: 'Bob' },
    u1: { name: 'Alice', score: 0 },
  });
  assert.deepEqual(
    board.map((r) => [r.uid, r.name, r.score, r.rank]),
    [
      ['u1', 'Alice', 0, 1],
      ['u2', 'Bob', 0, 1],
    ]
  );

  // same input, second call -> same order
  assert.deepEqual(
    leaderboard({ u2: { name: 'Bob' }, u1: { name: 'Alice', score: 0 } }),
    board
  );
});

test('leaderboard with everyone tied gives everyone rank 1', () => {
  const board = leaderboard({
    a: { name: 'A', score: 2 },
    b: { name: 'B', score: 2 },
    c: { name: 'C', score: 2 },
  });
  assert.deepEqual(board.map((r) => r.rank), [1, 1, 1]);
});

test('leaderboard handles empty, null and a single player', () => {
  assert.deepEqual(leaderboard({}), []);
  assert.deepEqual(leaderboard(null), []);
  assert.deepEqual(leaderboard(undefined), []);
  assert.deepEqual(leaderboard({ solo: { name: 'Solo', score: 7 } }), [
    { uid: 'solo', name: 'Solo', score: 7, rank: 1 },
  ]);
});

// ===========================================================================
// 12. edge cases
// ===========================================================================

test('empty pools object', () => {
  const res = generateRounds({ pools: {}, roundCount: 5 }, seeded(1));
  assert.deepEqual(res.rounds, []);
  assert.deepEqual(res.eligibleOwners, []);
  assert.deepEqual(res.droppedAmbiguous, []);
  assert.equal(res.requested, 5);
  assert.equal(res.available, 0);
  assert.equal(res.clamped, true);
  assert.equal(res.message, 'Only 0 rounds available — 0 players had usable videos');
});

test('single player', () => {
  const res = generateRounds({ pools: { alice: pool('a', 4) }, roundCount: 3 }, seeded(9));
  assert.equal(res.rounds.length, 3);
  assert.deepEqual(res.eligibleOwners, ['alice']);
  assert.equal(res.clamped, false);
  assert.equal(res.message, null);
  assert.equal(new Set(res.rounds.map((r) => r.videoId)).size, 3);
});

test('roundCount of 0 produces no rounds and is not treated as clamped', () => {
  const res = generateRounds(
    { pools: { alice: pool('a', 4), bob: pool('b', 4) }, roundCount: 0 },
    seeded(1)
  );
  assert.deepEqual(res.rounds, []);
  assert.equal(res.requested, 0);
  assert.equal(res.available, 0);
  assert.equal(res.clamped, false);
  assert.equal(res.message, null);
  assert.deepEqual([...res.eligibleOwners].sort(), ['alice', 'bob']);
});

test('missing / nonsense arguments do not throw', () => {
  assert.deepEqual(generateRounds().rounds, []);
  assert.deepEqual(generateRounds({}).rounds, []);
  assert.deepEqual(generateRounds({ pools: null, roundCount: 4 }, seeded(1)).rounds, []);
  assert.deepEqual(
    generateRounds({ pools: { a: 'not-an-array' }, roundCount: 4 }, seeded(1)).rounds,
    []
  );
  assert.deepEqual(
    generateRounds({ pools: { a: ['x1'] }, roundCount: -3 }, seeded(1)).rounds,
    []
  );
  assert.deepEqual(
    generateRounds({ pools: { a: ['x1'] }, roundCount: NaN }, seeded(1)).rounds,
    []
  );
});

test('non-string and blank videoIds are ignored', () => {
  const res = generateRounds(
    { pools: { alice: ['a1', '', '   ', 42, null, 'a2'] }, roundCount: 5 },
    seeded(1)
  );
  assert.equal(res.rounds.length, 2);
  assert.deepEqual(res.rounds.map((r) => r.videoId).sort(), ['a1', 'a2']);
});

test('a fractional roundCount is floored', () => {
  const res = generateRounds(
    { pools: { alice: pool('a', 5), bob: pool('b', 5) }, roundCount: 4.9 },
    seeded(1)
  );
  assert.equal(res.requested, 4);
  assert.equal(res.rounds.length, 4);
  assert.equal(res.clamped, false);
});

// ===========================================================================
// integration-ish: a full game shape
// ===========================================================================

test('a realistic game: rounds generate, votes score, leaderboard ranks', () => {
  const pools = {
    alice: pool('a', 5),
    bob: pool('b', 5),
    cara: pool('c', 5),
    // dan's scrape failed, so he is absent from pools entirely
  };
  const allPlayers = ['alice', 'bob', 'cara', 'dan'];

  const res = generateRounds({ pools, roundCount: 6 }, seeded(2026));
  assert.equal(res.rounds.length, 6);
  assert.equal(res.clamped, false);
  assert.ok(!res.eligibleOwners.includes('dan'));

  const scores = Object.fromEntries(allPlayers.map((uid) => [uid, 0]));

  for (const round of res.rounds) {
    const { eligible } = voteProgress(allPlayers, round.ownerUid, {});
    assert.equal(eligible.length, 3, 'owner sits out, everyone else votes');
    assert.ok(eligible.includes('dan'), 'a failed-scrape player still votes');

    // Everyone guesses correctly except the first eligible voter, who is also fastest —
    // so answering first is worth nothing on its own.
    const votes = {};
    eligible.forEach((uid, i) => {
      votes[uid] = { guess: i === 0 ? 'nobody' : round.ownerUid, at: 1000 + i * 10 };
    });

    const progress = voteProgress(allPlayers, round.ownerUid, votes);
    assert.equal(progress.allVoted, true);

    const { correct, incorrect, awards } = scoreRound(votes, round.ownerUid, allPlayers);
    assert.equal(correct.length, 2);
    assert.equal(incorrect.length, 1);
    // 3 eligible voters -> the ladder tops out at 3, so the two correct answers take 3 and
    // 2 in the order they landed. The fast wrong answer takes nothing.
    assert.deepEqual(
      awards.map((a) => a.points),
      [3, 2]
    );
    for (const a of awards) scores[a.uid] += a.points;
  }

  const board = leaderboard(
    Object.fromEntries(allPlayers.map((uid) => [uid, { name: uid, score: scores[uid] }]))
  );
  assert.equal(board.length, 4);
  assert.equal(board[0].rank, 1);
  for (let i = 1; i < board.length; i++) {
    assert.ok(board[i - 1].score >= board[i].score, 'board must be descending');
  }
  // 6 rounds x (3 + 2) points per round = 30 handed out
  assert.equal(board.reduce((n, r) => n + r.score, 0), 30);
});

test('already-played videos are only dealt once the fresh ones run out', () => {
  const pools = { a: pool('a', 4), b: pool('b', 4) };
  const played = new Set(['a1', 'a2', 'b1', 'b2']);
  for (let seed = 1; seed <= 50; seed++) {
    const short = generateRounds({ pools, roundCount: 4, played }, seeded(seed));
    assert.equal(short.rounds.length, 4);
    assert.ok(short.rounds.every((r) => !played.has(r.videoId)));
    // Needs every video, so repeats are allowed rather than the game being cut short.
    assert.equal(generateRounds({ pools, roundCount: 8, played }, seeded(seed)).rounds.length, 8);
  }
});
