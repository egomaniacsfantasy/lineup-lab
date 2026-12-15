import assert from 'node:assert/strict';
import test from 'node:test';
import { bracketView, playoffActuals } from '../server/engine/engine.js';

/**
 * Playoff games that have been played lock in.
 *
 * Records stop moving in the postseason, so before this a finished round 1 was
 * simulated all over again: eliminated teams kept title odds and the bracket
 * asked you to pick a game that was already over. The real result now advances
 * the real winner, in the sim (runBracket) and in the bracket view alike.
 */

const row = (matchupId, rosterId, points) => ({ matchupId, rosterId, points });

/* An 8-team fixed bracket over weeks 15-17: seeds 1..8 are rosters 1..8. */
const playoff = (actualResults, forcedBracket = {}) => ({
  playoffTeams: 8,
  playoffWeeks: [15, 16, 17],
  bracketOrder: [1, 8, 4, 5, 2, 7, 3, 6],
  playoffReseed: false,
  forcedBracket,
  actualResults,
});
const seeded = [1, 2, 3, 4, 5, 6, 7, 8];

test('only finished playoff weeks count, by pair, ignoring ties and byes', () => {
  const actuals = playoffActuals(
    {
      14: [row(1, 1, 100), row(1, 2, 90)],               // regular season: ignored
      15: [
        row(85, 3, 118.6), row(85, 5, 104.5),            // order-free pair key
        row(86, 2, 99), row(86, 4, 99),                  // tie: left to the sim
        row(null, 9, 50),                                // a bye row
      ],
    },
    [15, 16, 17],
  );
  assert.deepEqual([...actuals.keys()], [15]);
  const week15 = actuals.get(15);
  assert.equal(week15.size, 1);
  assert.equal(week15.get('3|5').winner, '3');
  assert.deepEqual(week15.get('3|5').points, { 3: 118.6, 5: 104.5 });
});

test('a played round 1 advances the real winners and opens the semifinals', () => {
  const actuals = playoffActuals(
    {
      15: [
        row(85, 1, 90), row(85, 8, 120),   // the 8 seed won
        row(86, 4, 121), row(86, 5, 110),
        row(87, 2, 111), row(87, 7, 100),
        row(88, 3, 118), row(88, 6, 101),
        row(89, 9, 80), row(89, 10, 70),   // consolation: no bracket pair
      ],
    },
    [15, 16, 17],
  );
  /* A user pick that contradicts the real result is ignored. */
  const view = bracketView(seeded, playoff(actuals, { '0:0': '1' }));
  assert.equal(view.rounds.length, 2);
  const [r1, semis] = view.rounds;
  assert.ok(r1.matchups.every((m) => m.final === true));
  assert.equal(r1.matchups[0].winnerRosterId, '8');
  assert.deepEqual(r1.matchups[0].points, { 1: 90, 8: 120 });
  assert.deepEqual(
    semis.matchups.map((m) => [m.a.rosterId, m.b.rosterId, m.winnerRosterId, m.final ?? false]),
    [['8', '4', null, false], ['2', '3', null, false]],
  );
});

test('with nothing played the bracket is round 1, open', () => {
  const view = bracketView(seeded, playoff(new Map()));
  assert.equal(view.rounds.length, 1);
  assert.ok(view.rounds[0].matchups.every((m) => m.winnerRosterId === null && !m.final));
});
