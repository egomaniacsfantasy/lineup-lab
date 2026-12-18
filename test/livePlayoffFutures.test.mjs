import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateSeasonLive } from '../server/engine/engine.js';

/**
 * Live futures move with a playoff round that is being played.
 *
 * In the postseason the current week is a playoff week, so there are no
 * regular-season pairs to re-roll. Before the fix the bracket drew that week from
 * the cached PREGAME params, so title odds stayed frozen all game long no matter
 * what the live scores did.
 */

const ids = ['1', '2', '3', '4', '5', '6', '7', '8'];
const flat = { players: [{ mean: 100, sigmaUp: 20, sigmaDown: 20 }] };

function baseline() {
  const sims = 4000;
  const R = ids.length;
  return {
    sims, seed: 7, week: 15, regularWeeks: 14, rosterIds: ids,
    teams: ids.map((id) => ({ rosterId: id, teamName: `T${id}`, record: { wins: 20 - Number(id) } })),
    // Seeds 1..8 = rosters 1..8 (wins descending); the regular season is over.
    base: new Map(ids.map((id) => [id, { wins: 20 - Number(id), pf: 0 }])),
    futures: { wins: new Int16Array(sims * R), pf: new Float64Array(sims * R), R },
    currentWeekPairs: [], // postseason: no regular-season games left
    playoff: {
      playoffTeams: 8, playoffWeeks: [15, 16, 17], bracketOrder: [1, 8, 4, 5, 2, 7, 3, 6],
      divisionOf: new Map(), divisionsEnabled: false, playoffReseed: false, actualResults: new Map(),
    },
    playoffParamsBy: new Map(ids.map((id) => [id, new Map([[15, flat], [16, flat], [17, flat]])])),
  };
}

const even = new Map(ids.map((id) => [id, { mean: 100, variance: 400 }]));
const title = (res, id) => res.find((t) => t.rosterId === id).titleProb;

test('a live round-1 blowout moves the title odds', () => {
  const pre = simulateSeasonLive(baseline(), even);
  // Mid-game: the 8 seed has a near-locked 60-point lead over the 1 seed.
  const live = new Map(even);
  live.set('8', { mean: 160, variance: 25 });
  live.set('1', { mean: 100, variance: 25 });
  const mid = simulateSeasonLive(baseline(), live);
  assert.ok(title(pre, '8') < 20, `pregame 8 seed ${title(pre, '8')}`);
  assert.ok(title(mid, '1') < 0.5, `1 seed should be ~eliminated, got ${title(mid, '1')}`);
  assert.ok(title(mid, '8') > title(pre, '8') + 5, `8 seed ${title(pre, '8')} -> ${title(mid, '8')}`);
});

test('later rounds still use the pregame params, not the live week', () => {
  // A live distribution only counts for the round being played: a huge week-15
  // number cannot carry a team through weeks 16-17.
  const live = new Map(even);
  live.set('8', { mean: 1000, variance: 1 });
  const mid = simulateSeasonLive(baseline(), live);
  const t8 = title(mid, '8');
  assert.ok(t8 > 15 && t8 < 35, `8 seed wins round 1 for sure, then ~coin flips: ${t8}`);
});
