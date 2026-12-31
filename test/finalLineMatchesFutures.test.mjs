import assert from 'node:assert/strict';
import test from 'node:test';
import { priceLeague } from '../server/engine/engine.js';

/**
 * The matchup line and the Futures sim read the SAME simulated games.
 *
 * Both draw each team's week score from the same per-(sim, week, team) stream on
 * the same seed, with the same player draw. So in a championship week,
 * where one game decides the title, a finalist's matchup win% and its title odds
 * are the same number, not two independent 10k-sim estimates that disagree by a
 * few tenths (a user saw 54.5% on the matchup and 53.9% in Futures).
 *
 * Checked twice: with the user in the final (the line goes through the histogram
 * path) and with the user watching (the plain path).
 */

const SLOTS = ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'FLEX', 'K', 'DEF'];
const REGULAR_WEEKS = 3;
const FINAL_WEEK = REGULAR_WEEKS + 1;

function buildLeague(userRosterId) {
  const catalog = {};
  const projections = [];
  let uid = 0;
  const P = (position, ppg) => {
    const id = `p${uid += 1}`;
    catalog[id] = { position, name: id, team: 'FA', injuryStatus: null };
    // Wide CIs on low means, so plenty of simulated scores land below 0.
    projections.push({ playerId: id, mean: ppg, stdev: ppg * 0.6, weekly: {}, weeklyCI: {} });
    return id;
  };
  const teams = [1, 2, 3, 4].map((rosterId) => {
    const s = 1.1 - rosterId * 0.04;
    const starters = [P('QB', 18 * s), P('RB', 14 * s), P('RB', 9 * s), P('WR', 13 * s), P('WR', 8 * s),
      P('TE', 6 * s), P('WR', 5 * s), P('K', 7 * s), P('DEF', 5 * s)];
    // Rosters 1 and 2 are the top two seeds by record, so they meet in the final.
    const wins = { 1: 3, 2: 2, 3: 1, 4: 0 }[rosterId];
    return {
      rosterId,
      teamName: `Team ${rosterId}`,
      ownerName: `Owner ${rosterId}`,
      isUser: rosterId === userRosterId,
      players: starters,
      starters,
      record: { wins, losses: REGULAR_WEEKS - wins, ties: 0 },
      pointsFor: 100 * wins,
      pointsAgainst: 0,
    };
  });
  const pair = (a, b, matchupId) => [
    { rosterId: a.rosterId, matchupId, starters: a.starters },
    { rosterId: b.rosterId, matchupId, starters: b.starters },
  ];
  const matchups = [...pair(teams[0], teams[1], 1), ...pair(teams[2], teams[3], 2)];
  return {
    league: {
      rosterPositions: SLOTS,
      regularSeasonWeeks: REGULAR_WEEKS,
      playoffWeekStart: FINAL_WEEK,
      playoffTeams: 2,
      scoringFamily: 'ppr',
      isDynasty: false,
    },
    teams,
    matchups,
    week: FINAL_WEEK,
    catalog,
    scheduleWeeks: [{ week: FINAL_WEEK, matchups }],
    overlay: null,
    projections: { version: 'final-crn-test-v1', projections },
  };
}

function check(userRosterId) {
  const priced = priceLeague(buildLeague(userRosterId));
  assert.ok(priced.available, 'the fixture league did not price');
  const final = priced.lines.find((line) => line.sides['1'] && line.sides['2']);
  assert.ok(final, 'no 1-vs-2 final among the lines');
  for (const id of [1, 2]) {
    const lineWin = final.sides[String(id)].winProbability;
    const title = priced.futures.find((f) => f.rosterId === id).titleProb;
    assert.equal(lineWin, Number(title.toFixed(1)),
      `roster ${id}: matchup ${lineWin}% vs title odds ${title}%`);
  }
  return final;
}

test('a finalist\'s matchup win% equals its title odds (user in the final)', () => {
  const final = check(1);
  assert.ok(final.sides['1'].histograms, 'the user\'s side should carry histograms');
  assert.equal(final.sides['1'].histograms.winProb * 100 > 0, true);
  assert.equal(
    Number((final.sides['1'].histograms.winProb * 100).toFixed(1)),
    final.sides['1'].winProbability,
    'the margin chart\'s win% must be the line\'s win%',
  );
});

test('a finalist\'s matchup win% equals its title odds (user not in the final)', () => {
  check(3);
});

test('a player\'s score can go below 0, and the over/under ladder says so', async () => {
  const { playerScoreDistribution } = await import('../server/engine/engine.js');
  // A kicker-like line: low mean, wide spread. The 80% floor sits below 0, the ladder
  // starts below 0, and "falls short of 0" has real probability, not a clamp at zero.
  const projectionMap = new Map([['k1', { playerId: 'k1', mean: 4, stdev: 5, weekly: {}, weeklyCI: {} }]]);
  const d = playerScoreDistribution('k1', projectionMap, { position: 'K', injuryStatus: null }, 1);
  assert.ok(d.available, 'the fixture player did not price');
  assert.ok(d.floor < 0, `80% floor should be below 0, got ${d.floor}`);
  assert.ok(d.ladder[0].line < 0, `ladder should start below 0, got ${d.ladder[0].line}`);
  const atZero = d.ladder.find((rung) => rung.line === 0);
  assert.ok(atZero && atZero.under > 0.1, `P(score < 0) should be real, got ${atZero?.under}`);
});
