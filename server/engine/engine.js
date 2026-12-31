/**
 * Odds Gods pricing engine (server-side).
 *
 * Inputs per matchup: both rosters' starters (+ user bench for swap
 * pricing), per-player Projection (mean, stdev) from the active import,
 * league scoring family. Outputs Line records with inputsHash so every
 * movement is diffable (the future notification stream), per-swap deltas
 * for the user's bench (legal moves only), and season futures.
 *
 * Matchup lines: 10,000-sim Monte Carlo over split-normal player
 * scores. Swap deltas: analytic normal approximation (documented — the
 * delta of means/variances is exact under the same model and keeps a
 * full-league recompute well under 2s). Futures: SEASON_SIMS-run remaining-
 * schedule simulation; title odds = playoff prob × strength share among
 * playoff teams (simplification, documented).
 */
import crypto from 'node:crypto';
import { getActiveProjections } from '../projections/store.js';
import { cached } from '../cache.js';
import { closedFormWinProb, buildLivePlayerScores } from './liveWinProb.js';
import { normalizeTeam } from '../live/nflGameStatus.js';
import { byeWeekFor } from '../config/byes.js';

export const SEASON_SIMS = 10_000; // player-level season Monte Carlo — Futures and movers
// Seeded player-level sims for the lineup-swap and waiver deltas. The headline matchup
// win% itself is read off the season sim's own SEASON_SIMS draws (crnWeekScores), so
// the line and Futures agree on the same games.
const MATCHUP_SIMS = 10_000;
// EVERY trade evaluation — the finder (best deals / per-manager / hub), the
// Build-a-Trade analyzer, and the counter-offer search — runs at THIS sim count.
// Same seed + same sim count + same drop logic => a given trade prices IDENTICALLY
// on every surface. It is below SEASON_SIMS so the finder can re-sim many trades
// inside the request budget; common random numbers keep each delta accurate.
const TRADE_SIMS = 4_000;
const Z80 = 1.2815515594; // 80% CI half-width in sigmas (matches our weekly CI)
const INV_SQRT_2PI = 0.3989422804014327;

const FLEX_ELIGIBILITY = {
  FLEX: ['RB', 'WR', 'TE'],
  WRRB_FLEX: ['WR', 'RB'],
  REC_FLEX: ['WR', 'TE'],
  SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'],
};

function slotAllows(slotLabel, position) {
  if (FLEX_ELIGIBILITY[slotLabel]) return FLEX_ELIGIBILITY[slotLabel].includes(position);
  return slotLabel === position;
}

function probToAmerican(prob) {
  // NO [1.5%,98.5%] clamp — a 99% team reads -9900, not a clamped -6567. Only guard
  // the exact 0/1 singularity (american odds are infinite there) with a tiny epsilon
  // so the number stays finite; the UI shows a check/dash at a genuine 100/0 off the
  // raw probability, not this odds value.
  const p = Math.min(1 - 1e-9, Math.max(1e-9, prob));
  const ml = p >= 0.5 ? Math.round((-100 * p) / (1 - p)) : Math.round((100 * (1 - p)) / p);
  // even money is always quoted +100, never -100
  return ml === -100 ? 100 : ml;
}

function americanToProb(ml) {
  return ml <= -100 ? -ml / (-ml + 100) : 100 / (ml + 100);
}

/**
 * Every mover is a positive-gain move by construction, so its quoted
 * "after" must never read worse than "before". Residual sim noise of a
 * count or two could otherwise flip the sign on tiny upgrades.
 */
function noWorseThan(before, after) {
  return americanToProb(after) >= americanToProb(before) ? after : before;
}

/**
 * Deterministic RNG (mulberry32), seeded from the pricing inputsHash.
 * Two sim runs with the same seed see identical random draws, so a
 * before/after comparison (movers, swap pricing) differs ONLY by the
 * input change. Without this, Monte Carlo noise could make adding a
 * better player look like it hurt your title odds.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng) {
  // Box-Muller
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function playerDistribution(playerId, projectionMap, catalogEntry, week = null) {
  const projection = projectionMap.get(playerId);

  // Per-week LOCK: a game that has already finished has a KNOWN score, so that one
  // week is pinned to the actual points with ZERO variance. This is checked FIRST --
  // before the OUT/IR zero below -- because a final score is ground truth: a player who
  // was hurt mid-game and is now flagged OUT (e.g. Zay Flowers scoring 26 then leaving)
  // still banked those points, and the current week must count them, not zero him. The
  // lock is scoped to the single locked week ONLY -- every other (future) week falls
  // through to the normal grid logic below with full variance, so a since-injured player
  // still projects zero for the weeks he'll actually miss (those aren't locked). Set from
  // the live matchup feed by applyLiveLocks/pinPlayedCurrentWeek and the trade analyzer.
  if (week != null && projection?.lockedWeekly) {
    const lp = projection.lockedWeekly[week] ?? projection.lockedWeekly[String(week)];
    if (lp != null) return { mean: Number(lp), stdev: 0, unpriced: false, zeroed: false };
  }

  // OUT/IR starters cost projection zero -- but only as a FALLBACK. When the player
  // has an injury-aware weekly grid for THIS week, the grid is authoritative and wins
  // (the pipeline already zeroes the weeks he misses and projects the weeks he returns,
  // e.g. an IR player due back week 8). Blanket-zeroing every week off the designation
  // is what stranded a returning player -- Zay Flowers, A.J. Brown -- at 0.0 all season.
  // So zero here only when there is NO week-specific grid value to trust (a genuinely
  // unpriced out/inactive player). The badge still shows the designation regardless.
  const status = (catalogEntry?.injuryStatus ?? '').toLowerCase();
  const isOutFlag = status === 'out' || status === 'ir' || catalogEntry?.status === 'Inactive';
  const grid = projection?.weekly ?? {};
  const hasWeekGrid = week != null && (grid[week] ?? grid[String(week)]) != null;
  if (isOutFlag && !hasWeekGrid) {
    return { mean: 0, stdev: 0, unpriced: false, zeroed: true };
  }

  if (!projection) {
    return { mean: 0, stdev: 0, unpriced: true, zeroed: false };
  }

  let { mean, stdev } = projection;

  // Week-specific projection from the import's game-level grid (already
  // opponent-adjusted). A full grid missing this week = the player's bye.
  const weekly = projection.weekly ?? {};
  const weeklyCount = Object.keys(weekly).length;
  if (week != null && weeklyCount > 0) {
    const weekMean = weekly[week] ?? weekly[String(week)];
    if (weekMean != null) {
      // A week the pipeline projects at 0 (injury out-week, season-ending IR) is a
      // certain 0: no spread. Otherwise its leftover CI sigma, with draws clipped at 0,
      // credits ~0.4*sigma phantom points per sim (Achane out for the season read ~1.2/wk).
      if (Number(weekMean) <= 0) return { mean: 0, stdev: 0, unpriced: false, zeroed: false };
      // Spread = THIS week's own floor/ceiling (the same 80% CI the split-normal
      // sims draw from), not the season-average sigma rescaled by weekMean/mean.
      // That ratio exploded for anyone whose remaining grid is mostly zeros: a
      // one-game fill-in QB (Wentz, wk9) averaged ~1.5/wk, so his 13.2 week got a
      // 9x sigma (107.6) and the live win% read a 13-pt lead as a coin flip.
      const wci = projection.weeklyCI?.[week] ?? projection.weeklyCI?.[String(week)];
      const wFloor = Number(wci?.floor);
      const wCeil = Number(wci?.ceiling);
      if (Number.isFinite(wFloor) && Number.isFinite(wCeil) && wCeil > wFloor) {
        stdev = Number(((wCeil - wFloor) / (2 * Z80)).toFixed(2));
      } else {
        // No per-week CI (e.g. the snapshot): old rescale, capped so a near-zero
        // season average can't blow the sigma up.
        const scale = mean > 0 ? weekMean / mean : 1;
        stdev = Number((stdev * Math.min(2, Math.max(0.25, scale))).toFixed(2));
      }
      mean = weekMean;
    } else {
      // Any grid missing this week = no game for him that week (bye, or a week the
      // pipeline dropped him from the depth chart) -> a certain 0. This used to require
      // >= 10 grid rows, a preseason-era guard: mid-season the grid only holds the
      // REMAINING weeks, so once fewer than 10 were left every bye fell back to the
      // player's average instead of 0.
      return { mean: 0, stdev: 0, unpriced: false, zeroed: true };
    }
  }

  return { mean, stdev, unpriced: false, zeroed: false };
}

export function teamDistribution(starterIds, projectionMap, catalog, week = null) {
  let mean = 0;
  let variance = 0;
  const unpriced = [];
  const zeroed = [];

  for (const id of starterIds) {
    const dist = playerDistribution(id, projectionMap, catalog[id], week);
    mean += dist.mean;
    variance += dist.stdev * dist.stdev;
    if (dist.unpriced) unpriced.push(id);
    if (dist.zeroed) zeroed.push(id);
  }

  return { mean, sigma: Math.sqrt(variance), unpriced, zeroed };
}

/**
 * Per-player split-normal params for the week: the mean plus ASYMMETRIC sigmas
 * backed out of our floor/ceiling (sigma = (bound - mean)/z, the exact inverse of
 * how the pipeline built the CI). Falls back to a symmetric sigma when no per-week
 * CI is present (e.g. the snapshot).
 */
function playerSimParams(playerId, projectionMap, catalogEntry, week) {
  const base = playerDistribution(playerId, projectionMap, catalogEntry, week);
  let sigmaDown = base.stdev;
  let sigmaUp = base.stdev;
  const ci = projectionMap.get(playerId)?.weeklyCI;
  if (base.mean > 0 && ci && week != null) {
    const wk = ci[week] ?? ci[String(week)];
    if (wk) {
      const fl = Number(wk.floor);
      const ce = Number(wk.ceiling);
      if (Number.isFinite(fl) && fl < base.mean) sigmaDown = (base.mean - fl) / Z80;
      if (Number.isFinite(ce) && ce > base.mean) sigmaUp = (ce - base.mean) / Z80;
    }
  }
  return { mean: base.mean, sigmaDown, sigmaUp };
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26; abs error ~1e-7). */
function stdNormCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = INV_SQRT_2PI * Math.exp((-z * z) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937
    + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

/** CDF of the engine's re-centered split-normal (median = mean - skewOffset). Continuous
 *  at the median (= 0.5), so over/under odds are exact and match the matchup sims. */
function splitNormalCdf(p, x) {
  const median = p.mean - (p.sigmaUp - p.sigmaDown) * INV_SQRT_2PI;
  if (x <= median) {
    return p.sigmaDown > 0 ? stdNormCdf((x - median) / p.sigmaDown) : (x < median ? 0 : 0.5);
  }
  return p.sigmaUp > 0 ? stdNormCdf((x - median) / p.sigmaUp) : (x > median ? 1 : 0.5);
}

/**
 * Over/under ladder + probability histogram for ONE player's week, priced off the
 * EXACT split-normal the matchup sims draw from -- so a rung here and the headline
 * matchup win% never disagree. Lines run floor->ceiling (the 80% CI) in `step`-point
 * rungs; each gives P(exceeds) / P(falls short). The histogram is per-bin probability
 * mass from the same CDF. Returns { available:false } when the player has no live
 * distribution (out / bye / unpriced) or { available:false, reason:'locked' } for a
 * finished game (fixed points, zero variance).
 */
export function playerScoreDistribution(playerId, projectionMap, catalogEntry, week, { step = 0.5 } = {}) {
  const p = playerSimParams(playerId, projectionMap, catalogEntry, week);
  if (!(p.mean > 0)) return { available: false, reason: 'unpriced' };
  if (!(p.sigmaUp > 0) && !(p.sigmaDown > 0)) {
    return { available: false, reason: 'locked', mean: Number(p.mean.toFixed(1)) };
  }
  // Scores can go below 0 (see splitNormalFromZ), so the 80% floor and the ladder can too.
  const floor = p.mean - Z80 * p.sigmaDown;
  const ceiling = p.mean + Z80 * p.sigmaUp;
  const lo = Math.floor(floor / step) * step;
  const hi = Math.ceil(ceiling / step) * step;
  const ladder = [];
  for (let line = lo; line <= hi + 1e-9; line += step) {
    const under = splitNormalCdf(p, line);
    ladder.push({
      line: Number(line.toFixed(1)),
      over: Number((1 - under).toFixed(4)),
      under: Number(under.toFixed(4)),
    });
  }
  const histogram = [];
  for (let x = lo; x < hi - 1e-9; x += step) {
    const prob = splitNormalCdf(p, x + step) - splitNormalCdf(p, x);
    histogram.push({
      lo: Number(x.toFixed(1)),
      hi: Number((x + step).toFixed(1)),
      mid: Number((x + step / 2).toFixed(2)),
      prob: Number(Math.max(0, prob).toFixed(4)),
    });
  }
  return {
    available: true,
    mean: Number(p.mean.toFixed(1)),
    floor: Number(floor.toFixed(1)),
    ceiling: Number(ceiling.toFixed(1)),
    sigmaDown: Number(p.sigmaDown.toFixed(2)),
    sigmaUp: Number(p.sigmaUp.toFixed(2)),
    step,
    ladder,
    histogram,
  };
}

/** Starter split-normal params for a roster's starters. */
function starterParams(starterIds, projectionMap, catalog, week = null) {
  return { players: starterIds.map((id) => playerSimParams(id, projectionMap, catalog[id], week)) };
}

/** Order slots so FLEX-type slots fill AFTER dedicated position slots: dedicated
 *  positions get their best players, then flex takes the best leftover. */
function flexLastSlots(slotLabels) {
  const dedicated = [];
  const flex = [];
  for (const s of slotLabels) (FLEX_ELIGIBILITY[s] ? flex : dedicated).push(s);
  return [...dedicated, ...flex];
}

/**
 * Max number of starting slots this roster can fill at once (bipartite matching,
 * Kuhn's algorithm). Ignores byes/injuries — this is about roster COMPOSITION:
 * "do I own enough bodies at the right positions to field a legal lineup at all."
 */
function maxSlotsFilled(playerIds, slotLabels, catalog) {
  const players = playerIds
    .map((id) => ({ id, position: catalog[id]?.position }))
    .filter((p) => p.position);
  // For each slot, which player-indices are eligible.
  const eligible = slotLabels.map((slot) =>
    players.map((p, i) => (slotAllows(slot, p.position) ? i : -1)).filter((i) => i >= 0),
  );
  const matchOfPlayer = new Array(players.length).fill(-1);
  const tryAssign = (slotIdx, seen) => {
    for (const pi of eligible[slotIdx]) {
      if (seen[pi]) continue;
      seen[pi] = true;
      if (matchOfPlayer[pi] === -1 || tryAssign(matchOfPlayer[pi], seen)) {
        matchOfPlayer[pi] = slotIdx;
        return true;
      }
    }
    return false;
  };
  let filled = 0;
  for (let s = 0; s < slotLabels.length; s += 1) {
    if (tryAssign(s, new Array(players.length).fill(false))) filled += 1;
  }
  return filled;
}

/** True iff the roster can fill every starting slot (a legal lineup exists). */
export function canFieldLineup(playerIds, slotLabels, catalog) {
  return maxSlotsFilled(playerIds, slotLabels, catalog) >= slotLabels.length;
}

/**
 * Optimal starting lineup for a roster in a given week -> split-normal params.
 * bestLineupDistribution fills each slot with the best eligible unused player by
 * that week's projection; a bye player projects 0, so he's automatically benched.
 */
function optimalLineupParams(playerIds, slotLabels, projectionMap, catalog, week) {
  const { starters } = bestLineupDistribution(
    playerIds,
    flexLastSlots(slotLabels),
    projectionMap,
    catalog,
    week,
  );
  return starterParams(starters, projectionMap, catalog, week);
}

/**
 * Optimal lineup for a week WITH per-slot detail (name/position/projection) so
 * the schedule week view can show exactly who each side is projected to start.
 * Same greedy fill as bestLineupDistribution (best eligible per slot, byes = 0),
 * but it also returns the slot->player mapping and the sim params.
 */
function optimalLineup(playerIds, slotLabels, projectionMap, catalog, week) {
  const orderedSlots = flexLastSlots(slotLabels);
  const pool = playerIds
    .map((id) => ({ id, position: catalog[id]?.position, dist: playerDistribution(id, projectionMap, catalog[id], week) }))
    .filter((p) => p.position);
  const used = new Set();
  const lineup = [];
  const starterIds = [];
  for (const slot of orderedSlots) {
    let best = null;
    for (const p of pool) {
      if (used.has(p.id)) continue;
      if (!slotAllows(slot, p.position)) continue;
      if (!best || p.dist.mean > best.dist.mean) best = p;
    }
    if (best) {
      used.add(best.id);
      starterIds.push(best.id);
      lineup.push({ slot, playerId: best.id, name: catalog[best.id]?.name ?? String(best.id), position: best.position, projection: Number(best.dist.mean.toFixed(1)) });
    } else {
      lineup.push({ slot, playerId: null, name: '—', position: null, projection: 0 });
    }
  }
  return { lineup, params: starterParams(starterIds, projectionMap, catalog, week) };
}

function sumMeans(params) {
  return params.players.reduce((s, p) => s + p.mean, 0);
}

/** Optimal starter assignment (slot -> playerId) for a week; byes (proj 0) lose. */
export function optimalAssign(playerIds, slotLabels, projectionMap, catalog, week) {
  const orderedSlots = flexLastSlots(slotLabels);
  const pool = playerIds
    .map((id) => ({ id, position: catalog[id]?.position, mean: playerDistribution(id, projectionMap, catalog[id], week).mean }))
    .filter((p) => p.position);
  const used = new Set();
  const assign = [];
  for (const slot of orderedSlots) {
    let best = null;
    for (const p of pool) {
      if (used.has(p.id)) continue;
      if (!slotAllows(slot, p.position)) continue;
      if (!best || p.mean > best.mean) best = p;
    }
    if (best) { used.add(best.id); assign.push({ slot, playerId: best.id }); }
    else assign.push({ slot, playerId: null });
  }
  return assign;
}

// Projected points contributed by ONE position's STARTERS in the optimal lineup
// (dedicated slots + any flex slots that position wins). Used only to test
// whether a trade upgrades a specific position the user asked to improve.
function positionStarterMean(playerIds, position, slotLabels, projectionMap, catalog) {
  const assign = optimalAssign(playerIds, slotLabels, projectionMap, catalog, null);
  let mean = 0;
  for (const a of assign) {
    if (a.playerId && catalog[a.playerId]?.position === position) {
      mean += projectionMap.get(a.playerId)?.mean ?? 0;
    }
  }
  return mean;
}

// Fallback replacement floor when the projection universe has no free agent at a
// position (e.g. synthetic tests). Real leagues override this per-position with
// the best available free agent (see replacementLevels).
const REPLACEMENT_FALLBACK = { QB: 12, RB: 6, WR: 6, TE: 5, K: 7, DEF: 6, DST: 6 };

/**
 * Per-position waiver "replacement" value = the projection of the BEST free agent
 * at that position (highest-projected player not on any team's roster). This is
 * what a manager would stream when a required slot can't be filled, and it is
 * automatically league-size-aware: fewer teams => fewer players rostered => the
 * best available free agent is a better player => a higher replacement level.
 */
export function replacementLevels(teams, projectionMap, catalog) {
  const rostered = new Set((teams ?? []).flatMap((t) => (t.players ?? []).map(String)));
  const byPos = new Map();
  for (const [id] of projectionMap) {
    if (rostered.has(String(id))) continue;
    const pos = catalog[id]?.position;
    if (!pos) continue;
    // Injury-aware season mean: playerDistribution zeroes OUT/IR players, so an
    // injured free agent can't set an inflated replacement level.
    const mean = playerDistribution(id, projectionMap, catalog[id], null).mean;
    if (!Number.isFinite(mean) || mean <= 0) continue;
    if (!byPos.has(pos) || mean > byPos.get(pos)) byPos.set(pos, mean);
  }
  return (pos) => byPos.get(pos) ?? REPLACEMENT_FALLBACK[pos] ?? 5;
}

/**
 * Optimal-lineup starter params with a WAIVER FLOOR: every starting slot scores
 * at least its positional replacement level (the best available free agent). A
 * manager would never start a bye/injured/below-replacement player in a required
 * slot when a free agent is available — they stream one. This covers three cases
 * the raw optimal lineup gets wrong by scoring 0: an unfilled slot (no player at
 * that position), a bye player (projection 0 that week), and a starter projected
 * below the streamable replacement.
 */
function streamedLineupParams(playerIds, slotLabels, projectionMap, catalog, week, replacementFor) {
  const assign = optimalAssign(playerIds, slotLabels, projectionMap, catalog, week);
  const players = [];
  for (const a of assign) {
    // Replacement level for this slot (FLEX = best streamable among its positions).
    const repl = FLEX_ELIGIBILITY[a.slot]
      ? Math.max(...FLEX_ELIGIBILITY[a.slot].map((p) => replacementFor(p)))
      : replacementFor(a.slot);
    const own = a.playerId ? playerSimParams(a.playerId, projectionMap, catalog[a.playerId], week) : null;
    if (own && own.mean >= repl) {
      players.push(own);
    } else {
      const sd = Math.max(1, repl * 0.4);
      players.push({ mean: repl, sigmaDown: sd, sigmaUp: sd });
    }
  }
  return { players };
}

/**
 * A team's projected points for one week under the ONE lineup rule the whole app
 * shares: the CURRENT (ongoing) week uses the team's ACTUAL set starters — the user
 * controls it, so an empty slot scores 0 — and every FUTURE week uses the optimal
 * lineup with byes/empty slots filled at replacement level. Same split as the
 * weekly lines (engine.js) and the season sim (seasonSetup). Exported so the
 * Predictor / forks / projected-scores in leverage.js price weeks identically.
 */
export function teamWeekProjection(team, week, currentWeek, slotLabels, projectionMap, catalog, replacementFor) {
  if (week === currentWeek) {
    return teamDistribution(team.starters ?? [], projectionMap, catalog, week).mean;
  }
  return sumMeans(streamedLineupParams(team.players ?? [], slotLabels, projectionMap, catalog, week, replacementFor));
}

/** Actual starter assignment from a provider starters array (aligned to slots). */
function actualAssign(starterIds, slotLabels) {
  return slotLabels.map((slot, i) => {
    const id = starterIds?.[i];
    return { slot, playerId: id && id !== '0' ? id : null };
  });
}

/**
 * Full roster detail for one team in one week: the starting lineup (by slot) plus
 * the bench (everyone else), each with that week's projection, plus the sim params
 * for the starters. Lets the schedule week view compare starters vs bench.
 */
function rosterDetail(starterAssign, allPlayerIds, projectionMap, catalog, week) {
  const proj = (id) => (id ? Number(playerDistribution(id, projectionMap, catalog[id], week).mean.toFixed(1)) : 0);
  const starters = starterAssign.map(({ slot, playerId }) => ({
    slot,
    playerId: playerId ?? null,
    name: playerId ? (catalog[playerId]?.name ?? String(playerId)) : '—',
    position: playerId ? (catalog[playerId]?.position ?? null) : null,
    projection: proj(playerId),
  }));
  const starterSet = new Set(starterAssign.map((s) => s.playerId).filter(Boolean));
  const bench = allPlayerIds
    .filter((id) => !starterSet.has(id))
    .map((id) => ({
      slot: 'BN',
      playerId: id,
      name: catalog[id]?.name ?? String(id),
      position: catalog[id]?.position ?? null,
      projection: proj(id),
    }))
    .sort((a, b) => b.projection - a.projection);
  return { starters, bench, params: starterParams([...starterSet], projectionMap, catalog, week) };
}

/**
 * One draw from a player's asymmetric CI, CENTERED ON THE MEAN. A raw split-normal
 * averages above its mode when right-skewed, which would bias team totals and
 * unfairly reward high-ceiling lineups; subtracting the skew offset makes
 * E[draw] = mean while keeping the CI's asymmetric shape.
 *
 * NOT floored at 0 (user 2026-12-31): a fantasy score can go negative (a QB's
 * interceptions and fumbles, a defense's points allowed, a kicker's misses), so
 * every sim in the app draws below 0 when the distribution reaches there. That
 * also keeps E[draw] = mean exactly, so simulated totals sit on the displayed
 * projections and match the unclamped splitNormalCdf the over/under ladder uses.
 */
/** Split-normal draw from a GIVEN standard-normal z (enables common random numbers). */
function splitNormalFromZ(p, z) {
  const s = z >= 0 ? p.sigmaUp : p.sigmaDown;
  const skewOffset = (p.sigmaUp - p.sigmaDown) * INV_SQRT_2PI;
  return p.mean - skewOffset + z * s;
}

function splitNormalDraw(p, rng) {
  return splitNormalFromZ(p, gaussian(rng));
}


/**
 * Player-level Monte Carlo win probability: each sim draws every starter from
 * their own asymmetric CI, sums the lineup, and compares to the opponent's.
 * Seeded shared rng -> identical every run, and A's win% + B's win% = 100%.
 */
function simulateMatchupWinProb(a, b, rng) {
  let wins = 0;
  for (let i = 0; i < MATCHUP_SIMS; i += 1) {
    let scoreA = 0;
    for (const p of a.players) scoreA += splitNormalDraw(p, rng);
    let scoreB = 0;
    for (const p of b.players) scoreB += splitNormalDraw(p, rng);
    if (scoreA > scoreB) wins += 1;
    else if (scoreA === scoreB) wins += 0.5;
  }
  return wins / MATCHUP_SIMS;
}

/**
 * One team's simulated scores for `week`, drawn from the EXACT per-(sim, week, team)
 * streams the season sim uses (drawTeamScoreCRN with the same seed and SEASON_SIMS).
 * The headline matchup lines are built from these, so a week's matchup win% and the
 * Futures sim read the same simulated games: when one game decides the title (the
 * final), the matchup win% and the title odds come out identical, not two
 * independent 10k-sim estimates a few tenths apart.
 */
function crnWeekScores(params, seed, week, rosterId, sims = SEASON_SIMS) {
  const out = new Float64Array(sims);
  for (let sim = 0; sim < sims; sim += 1) out[sim] = drawTeamScoreCRN(params, seed, sim, week, rosterId);
  return out;
}

/** P(A beats B) over paired per-sim scores; an exact tie counts half. */
function pairedWinProb(scoreA, scoreB) {
  let wins = 0;
  for (let i = 0; i < scoreA.length; i += 1) {
    if (scoreA[i] > scoreB[i]) wins += 1;
    else if (scoreA[i] === scoreB[i]) wins += 0.5;
  }
  return wins / scoreA.length;
}

/** Density histogram of a sample array: equal-width bins whose areas sum to 1. */
function densityHistogram(values, nbins = 32) {
  const n = values.length;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  if (!(max > min)) max = min + 1; // degenerate guard
  const width = (max - min) / nbins;
  const counts = new Array(nbins).fill(0);
  for (let i = 0; i < n; i += 1) {
    let idx = Math.floor((values[i] - min) / width);
    if (idx < 0) idx = 0;
    else if (idx >= nbins) idx = nbins - 1;
    counts[idx] += 1;
  }
  const bins = counts.map((c, i) => ({
    x: Number((min + (i + 0.5) * width).toFixed(2)), // bin center
    density: Number((c / (n * width)).toFixed(6)),
  }));
  return {
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
    mean: Number((sum / n).toFixed(2)),
    binWidth: Number(width.toFixed(3)),
    bins,
  };
}

/**
 * The three matchup distributions from the USER's perspective, built from the SAME
 * per-sim scores as the matchup line and the Futures sim (crnWeekScores, the same
 * unfloored draw as every other sim in the app). The margin chart and the returned
 * winProb use those scores as drawn, so the chart's win% is exactly the line's win%
 * and the Futures sim's. The draw is centred on the mean, so each simulated total
 * already averages its displayed projection (projA / projB, the sum of player
 * means); the two score ribbons are shifted by the leftover Monte-Carlo noise
 * (a few hundredths) so their "on average" labels read the number on the line. The
 * shift moves a ribbon, never its shape, and never touches the margin or the win%.
 */
function matchupHistograms(scoreA, scoreB, userIsA, projA, projB) {
  const n = scoreA.length;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i += 1) {
    sumA += scoreA[i];
    sumB += scoreB[i];
  }
  const shiftA = projA - sumA / n;
  const shiftB = projB - sumB / n;
  const you = new Float64Array(n);
  const opp = new Float64Array(n);
  const margin = new Float64Array(n);
  let wins = 0;
  for (let i = 0; i < n; i += 1) {
    const ya = userIsA ? scoreA[i] : scoreB[i];
    const oa = userIsA ? scoreB[i] : scoreA[i];
    you[i] = ya + (userIsA ? shiftA : shiftB);
    opp[i] = oa + (userIsA ? shiftB : shiftA);
    margin[i] = ya - oa;
    if (ya > oa) wins += 1;
    else if (ya === oa) wins += 0.5;
  }
  return {
    sims: n,
    winProb: wins / n,
    you: densityHistogram(you),
    opponent: densityHistogram(opp),
    margin: densityHistogram(margin),
  };
}

function lineFromDistributions(a, b, winProb) {
  return {
    moneyline: probToAmerican(winProb),
    winProbability: Number((winProb * 100).toFixed(1)),
    projection: Number(a.mean.toFixed(1)),
    spread: Number((a.mean - b.mean).toFixed(1)),
    total: Number((a.mean + b.mean).toFixed(1)),
  };
}

// Order-independent [rosterId, starters] list for the hashes below. The providers
// do NOT guarantee a stable team order across fetches, and an unsorted list would
// reshuffle both the cache key AND the seed hash on every live cycle — reseeding
// the whole season Monte Carlo and drifting the futures (playoff/title odds) on
// every toggle, even with a static game. Sorting by rosterId holds it fixed.
function _seedStarters(teams) {
  return [...teams]
    .sort((a, b) => String(a.rosterId).localeCompare(String(b.rosterId)))
    .map((t) => [t.rosterId, t.starters]);
}

export function computeInputsHash({ projectionVersion, teams, week, overlay }) {
  const payload = JSON.stringify({
    projectionVersion,
    week,
    starters: _seedStarters(teams),
    // A user's projection overlay is part of the inputs: their adjusted lines
    // must cache and seed independently of the house line.
    overlay: overlay ?? null,
  });
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16);
}

// Seed hash for the sim's RANDOM stream. It deliberately EXCLUDES
// projectionVersion (unlike computeInputsHash, which identifies a cache/record
// state). Reason: projectionVersion churns constantly — it ends in
// a counter that used to change between builds — so if the
// seed tracked it, every version bump would reshuffle the entire common-random-
// number stream and re-roll every team's title odds from scratch, making the
// displayed championship % (and every trade delta) jump on refresh. Keying the
// seed to the STABLE inputs (rosters + week + overlay) holds the noise fixed, so
// projections still move the odds through the mean scores but smoothly (proper
// CRN — noise cancels between two states instead of being re-drawn).
export function computeSeedHash({ teams, week, overlay }) {
  const payload = JSON.stringify({
    week,
    starters: _seedStarters(teams),
    overlay: overlay ?? null,
  });
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16);
}

/**
 * Apply a user's projection overlay onto a base projection. The overlay holds
 * absolute points the user set ({ base, weekly }), not deltas — Franco is the
 * starting point, the user's number wins where present, everything else stays
 * Franco. This is the "my book, my line" merge: Franco → user.
 */
/**
 * Live-score lock: for the CURRENT week, replace a finished player's projection
 * with their ACTUAL points and zero variance (floor = ceiling = mean), so the
 * sim draws exactly that score every iteration and treats them as decided. Mutates
 * projectionMap in place. No-op when liveLocks is empty — so the normal
 * projection-only pricing path is 100% unchanged, and this only activates during
 * a live game week once finished players are passed in.
 */
export function applyLiveLocks(projectionMap, liveLocks, week) {
  if (!liveLocks || week == null) return projectionMap;
  for (const playerId of Object.keys(liveLocks)) {
    const pts = Number(liveLocks[playerId]);
    if (!Number.isFinite(pts)) continue;
    const proj = projectionMap.get(playerId);
    if (!proj) continue;
    // Lock ONLY the current week to the actual score (zero variance), via the per-week
    // lock read at the top of playerDistribution. Do NOT touch the global stdev or the
    // future weeks: a finished player still projects normally, with full variance, for
    // weeks 2..n. The previous version set stdev:0 GLOBALLY, which zeroed every finished
    // player's rest-of-season variance -- and since nearly everyone has played by the
    // time a week is scored, that made the whole season sim near-deterministic and
    // inflated the stronger teams' playoff/title odds across the entire league (a team
    // could even see its title odds RISE after losing, because variance that would let
    // weaker teams catch it was gone). Per-week locking fixes that while still pinning
    // the current week to reality.
    projectionMap.set(playerId, {
      ...proj,
      lockedWeekly: { ...(proj.lockedWeekly ?? {}), [week]: pts, [String(week)]: pts },
    });
  }
  return projectionMap;
}

/**
 * Pin every already-played player's CURRENT week to his actual score (zero variance)
 * from the league matchup feed -- INDEPENDENT of the live scoreboard, so the current
 * week resolves on real results whether or not live mode is on, and immediately after a
 * redeploy (when the scoreboard-derived finalTeams set is still empty). This is the fix
 * for the current week being simulated on projections that ignore banked points: an
 * already-decided matchup (you're down 80) was showing you as a favorite because the
 * played players contributed 0.
 *
 * "Played" is read from the projection grid, which the pipeline trims per team by
 * kickoff: a player whose current-week row is ABSENT from a populated grid has played
 * (his combine row was dropped) -- or is on bye, which correctly locks him to his 0 --
 * while a player whose current week is still PRESENT has not played yet and keeps his
 * normal projection variance. We pin to the actual points from the matchup feed via the
 * per-week lockedWeekly that playerDistribution reads, so FUTURE weeks are untouched.
 */
export function pinPlayedCurrentWeek(projectionMap, matchups, week) {
  if (week == null || !Array.isArray(matchups)) return projectionMap;
  const pts = {};
  for (const m of matchups) Object.assign(pts, m?.playersPoints ?? {});
  for (const [pidStr, val] of Object.entries(pts)) {
    let key = pidStr;
    let proj = projectionMap.get(pidStr);
    if (!proj) {
      const n = Number(pidStr);
      if (!Number.isNaN(n) && projectionMap.has(n)) { key = n; proj = projectionMap.get(n); }
    }
    if (!proj) continue;
    const weekly = proj.weekly ?? {};
    if (Object.keys(weekly).length === 0) continue;                       // no grid -> can't infer
    if (weekly[week] != null || weekly[String(week)] != null) continue;   // still to play -> keep variance
    const num = Number(val);
    if (!Number.isFinite(num)) continue;
    projectionMap.set(key, { ...proj, lockedWeekly: { ...(proj.lockedWeekly ?? {}), [week]: num, [String(week)]: num } });
  }
  return projectionMap;
}

export function applyOverlay(projectionMap, overlay) {
  if (!overlay || typeof overlay !== 'object') return projectionMap;
  for (const [playerId, ov] of Object.entries(overlay)) {
    if (!ov || typeof ov !== 'object') continue;
    const base = projectionMap.get(playerId) ?? {
      playerId,
      mean: 0,
      stdev: 6,
      weekly: {},
    };
    const next = { ...base };
    if (typeof ov.base === 'number' && Number.isFinite(ov.base)) {
      next.mean = ov.base;
      // Weekly matchups price off weekly[week], not the season mean, so shift
      // the whole weekly grid to the user's level while keeping Franco's
      // week-to-week shape. (e.g. base 12.8 → 16 scales every week by 1.25.)
      const oldMean = base.mean;
      if (base.weekly && oldMean > 0) {
        const factor = ov.base / oldMean;
        const scaled = {};
        for (const [w, v] of Object.entries(base.weekly)) scaled[w] = v * factor;
        next.weekly = scaled;
      }
    }
    if (ov.weekly && typeof ov.weekly === 'object') {
      // Explicit per-week overrides win over the scaled grid.
      next.weekly = { ...(next.weekly ?? base.weekly ?? {}), ...ov.weekly };
    }
    projectionMap.set(playerId, next);
  }
  return projectionMap;
}

/**
 * A player is LOCKED for roster movement once his game this week has started/finished:
 * he can no longer be benched, started, added or dropped, so no start/sit or waiver
 * recommendation may involve him. TWO independent signals (either locks):
 *   1. pinned actual score -- projectionMap[id].lockedWeekly[week] is set by
 *      pinPlayedCurrentWeek for ANY player (incl. D/ST) who already has a real score
 *      this week. This is the app's own "already played" flag and does NOT depend on
 *      the scoreboard read or the priced-week guard, so it catches a finished D/ST /
 *      K / QB even when `lockedTeams` is empty. It is the ROBUST primary signal.
 *   2. kicked-off team -- `lockedTeams` (from getLockedNflTeams, normalized) covers a
 *      player whose team's game is in progress but who hasn't accrued points yet, and
 *      free agents (who are never in the matchup feed so never get a lockedWeekly pin).
 * A bye player is in neither (no matchup points pinned, team not on the scoreboard),
 * so he stays benchable -- correct.
 */
function isPlayerLocked(playerId, catalog, lockedTeams, projectionMap = null, week = null) {
  if (playerId == null) return false;
  if (projectionMap != null && week != null) {
    const lw = projectionMap.get(playerId)?.lockedWeekly;
    if (lw && (lw[week] != null || lw[String(week)] != null)) return true;
  }
  if (lockedTeams && lockedTeams.size > 0) {
    const team = catalog?.[playerId]?.team;
    if (team && lockedTeams.has(normalizeTeam(team))) return true;
  }
  return false;
}

/**
 * Price one league: matchup lines, user swap deltas, season futures.
 * @param {object} ctx { league, teams, matchups, week, catalog, scheduleWeeks }
 */
/**
 * Prepare a raw league ctx (projections = version + list) into the shape every sim
 * needs: a projectionMap keyed by player id (overlay + live-locks applied), slotLabels,
 * catalog, and the stable per-league seed. ONE place, so the Predictor / leverage
 * endpoints price against the EXACT same projections as priceLeague -- no drift, which
 * is the whole point of not rebuilding this outside the engine. Returns null if there
 * are no projections.
 */
/**
 * Every "this already happened" pin the season sim needs, in one place, so the
 * hub's odds and every trade tool (analyzer, finder/sender, counter) price the
 * SAME world: scoreboard-final games at their real score (applyLiveLocks, live
 * the moment a game ends), players the pipeline already trimmed
 * (pinPlayedCurrentWeek), and finished-but-unsettled prior weeks.
 */
export function pinLeagueActuals(projectionMap, ctx, week) {
  applyLiveLocks(projectionMap, ctx.liveLocks, week);
  pinPlayedCurrentWeek(projectionMap, ctx.matchups, week);
  for (const [w, ms] of Object.entries(ctx.priorFinalMatchups ?? {})) {
    pinPlayedCurrentWeek(projectionMap, ms, Number(w));
  }
  return projectionMap;
}

export function prepareLeagueCtx(ctx) {
  const active = ctx.projections ?? getActiveProjections();
  if (!active) return null;
  const { league, teams, week, overlay } = ctx;
  // Starting slots for this league (exclude bench/IR/taxi).
  const slotLabels = (league.rosterPositions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));
  const projectionMap = new Map(active.projections.map((p) => [p.playerId, p]));
  applyOverlay(projectionMap, overlay);               // user's numbers on top of Franco
  // Live final-game locks + pipeline-trimmed played players + completed-but-
  // unsettled PRIOR weeks (rolled past by advanceWeekIfComplete before the
  // provider settled the record; still simulated, so pinned from their finals).
  pinLeagueActuals(projectionMap, ctx, week);
  // Stable seed from rosters + week + overlay only (NOT record/schedule), so conditioning
  // a season on a pick reuses the identical random draws (common random numbers).
  const seed = parseInt(computeSeedHash({ teams, week, overlay }).slice(0, 8), 16);
  return { ...ctx, catalog: ctx.catalog ?? ctx.players, active, slotLabels, projectionMap, seed };
}

export function priceLeague(ctx) {
  const prepared = prepareLeagueCtx(ctx);
  if (!prepared) {
    return { available: false, reason: 'no_projections' };
  }
  const { league, teams, matchups, week, catalog, scheduleWeeks, overlay,
          active, slotLabels, projectionMap, seed } = prepared;

  const inputsHash = computeInputsHash({
    projectionVersion: active.version,
    teams,
    week,
    overlay: overlay ?? null,
  });

  // ── matchup lines ──
  const teamsByRoster = new Map(teams.map((t) => [t.rosterId, t]));
  const distByRoster = new Map(
    teams.map((t) => [t.rosterId, teamDistribution(t.starters, projectionMap, catalog, week)]),
  );
  // Per-player split-normal params (asymmetric CI) for the headline matchup sim.
  const paramsByRoster = new Map(
    teams.map((t) => [t.rosterId, starterParams(t.starters, projectionMap, catalog, week)]),
  );

  // Per-week distributions for the futures sim: each remaining week uses
  // that week's game-level projections (byes priced as real zeros).
  const weekDistCache = new Map();
  const distForWeek = (rosterId, w) => {
    const key = `${rosterId}|${w}`;
    let dist = weekDistCache.get(key);
    if (!dist) {
      dist = teamDistribution(
        teamsByRoster.get(rosterId)?.starters ?? [],
        projectionMap,
        catalog,
        w,
      );
      weekDistCache.set(key, dist);
    }
    return dist;
  };

  const byMatchup = new Map();
  matchups.forEach((m) => {
    if (m.matchupId == null) return;
    const list = byMatchup.get(m.matchupId) ?? [];
    list.push(m);
    byMatchup.set(m.matchupId, list);
  });

  // `seed` comes from prepareLeagueCtx above (one seed per inputs state; identical
  // inputs always price identically). It is the SAME seed the Futures sim below runs
  // on, and each team's week scores come from the same per-(sim, week, team) streams
  // (crnWeekScores), so the matchup lines and Futures read identical simulated games.

  const lines = [];
  // The user's own displayed win% this week — captured here so the market's
  // waiver card can anchor its "before" to the EXACT number the matchup shows
  // (not a second, independently-seeded sim that drifts by noise).
  const userRosterIdForLines = teams.find((t) => t.isUser)?.rosterId ?? null;
  let userDisplayWinProb = null;
  byMatchup.forEach((pair, matchupId) => {
    if (pair.length !== 2) return;
    const [a, b] = pair;
    const distA = distByRoster.get(a.rosterId);
    const distB = distByRoster.get(b.rosterId);
    // Player-level asymmetric sim for win%, on the Futures sim's own draws for this
    // week (same seed, same per-(sim, week, team) streams, same player draw), so
    // a matchup's win% here is the probability the Futures sim gives the same game.
    // projection/spread/total below stay the sum of player means (distByRoster).
    // For the USER's own matchup the same per-sim scores also build the margin /
    // your-points / opponent-points histograms (see matchupHistograms).
    const isUserMatchup =
      a.rosterId === userRosterIdForLines || b.rosterId === userRosterIdForLines;
    const scoreA = crnWeekScores(paramsByRoster.get(a.rosterId), seed, week, a.rosterId);
    const scoreB = crnWeekScores(paramsByRoster.get(b.rosterId), seed, week, b.rosterId);
    let winProbA = pairedWinProb(scoreA, scoreB);
    let userHistograms = null;
    if (isUserMatchup) {
      const userIsA = a.rosterId === userRosterIdForLines;
      userHistograms = matchupHistograms(scoreA, scoreB, userIsA, distA.mean, distB.mean);
      winProbA = userIsA ? userHistograms.winProb : 1 - userHistograms.winProb;
    }
    if (a.rosterId === userRosterIdForLines) userDisplayWinProb = winProbA;
    else if (b.rosterId === userRosterIdForLines) userDisplayWinProb = 1 - winProbA;

    lines.push({
      matchupId,
      week,
      computedAt: Date.now(),
      inputsHash,
      sides: {
        [a.rosterId]: {
          ...lineFromDistributions(distA, distB, winProbA),
          unpricedStarters: distA.unpriced,
          zeroedStarters: distA.zeroed,
          ...(a.rosterId === userRosterIdForLines && userHistograms
            ? { histograms: userHistograms }
            : {}),
        },
        [b.rosterId]: {
          ...lineFromDistributions(distB, distA, 1 - winProbA),
          unpricedStarters: distB.unpriced,
          zeroedStarters: distB.zeroed,
          ...(b.rosterId === userRosterIdForLines && userHistograms
            ? { histograms: userHistograms }
            : {}),
        },
      },
    });
  });

  // ── user swap deltas (legal moves only — roster legality from league) ──
  const userTeam = teams.find((t) => t.isUser) ?? null;
  const userSwaps = [];
  let playerMeans = {};

  if (userTeam) {
    const userMatchup = matchups.find((m) => m.rosterId === userTeam.rosterId);
    const oppMatchup = userMatchup
      ? matchups.find(
          (m) => m.matchupId === userMatchup.matchupId && m.rosterId !== userTeam.rosterId,
        )
      : null;

    // Off-season fallback: no scheduled opponent yet — price swaps against
    // the league-median team so the board never fabricates an opponent.
    const fallbackStarters = userTeam.starters;
    const usingFallback = !(userMatchup && oppMatchup) && fallbackStarters.length > 0;

    if ((userMatchup && oppMatchup) || usingFallback) {
      const oppDist = usingFallback
        ? leagueMedianDistribution(distByRoster)
        : distByRoster.get(oppMatchup.rosterId);
      const starterIds = usingFallback ? fallbackStarters : userMatchup.starters;
      const bench = userTeam.players.filter((id) => !starterIds.includes(id));

      // Phase 3: start/sit deltas from the SAME player-level split-normal sim as
      // the matchup win%, using COMMON RANDOM NUMBERS. We pre-draw the opponent
      // total, each starter's draw, and the standard-normal z per slot, then reuse
      // them for every candidate swap — so the delta reflects only the swapped
      // player (a ±0.x% is signal, not simulation noise).
      const userStarterP = starterIds.map((id) => playerSimParams(id, projectionMap, catalog[id], week));
      const oppP = usingFallback
        ? [{ mean: oppDist.mean, sigmaUp: oppDist.sigma, sigmaDown: oppDist.sigma }]
        : (paramsByRoster.get(oppMatchup.rosterId)?.players ?? []);

      const N = MATCHUP_SIMS;
      const swapRng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
      const oppTotal = new Float64Array(N);
      const baseTotal = new Float64Array(N);
      const slotZ = userStarterP.map(() => new Float64Array(N));
      const slotDraw = userStarterP.map(() => new Float64Array(N));
      for (let i = 0; i < N; i += 1) {
        let opp = 0;
        for (const p of oppP) opp += splitNormalDraw(p, swapRng);
        oppTotal[i] = opp;
        let base = 0;
        for (let j = 0; j < userStarterP.length; j += 1) {
          const z = gaussian(swapRng);
          slotZ[j][i] = z;
          const d = splitNormalFromZ(userStarterP[j], z);
          slotDraw[j][i] = d;
          base += d;
        }
        baseTotal[i] = base;
      }
      let baseWins = 0;
      for (let i = 0; i < N; i += 1) {
        if (baseTotal[i] > oppTotal[i]) baseWins += 1;
        else if (baseTotal[i] === oppTotal[i]) baseWins += 0.5;
      }
      const baseWinProb = baseWins / N;
      const baseMean = userStarterP.reduce((s, p) => s + p.mean, 0);

      starterIds.forEach((starterId, slotIndex) => {
        const slotLabel = slotLabels[slotIndex] ?? 'FLEX';
        const starterParam = userStarterP[slotIndex];
        const zForSlot = slotZ[slotIndex];
        const drawForSlot = slotDraw[slotIndex];

        // Locked starter (his game has kicked off) can't be moved out -> offer no swap
        // for this slot. Guards the "bench Michael Wilson mid-game for Pollard" bug.
        if (isPlayerLocked(starterId, catalog, ctx.lockedTeams, projectionMap, week)) return;

        bench.forEach((benchId) => {
          const benchPosition = catalog[benchId]?.position;
          if (!benchPosition || !slotAllows(slotLabel, benchPosition)) return; // illegal swap
          // Locked bench player (his game has kicked off / is over) can't be started.
          if (isPlayerLocked(benchId, catalog, ctx.lockedTeams, projectionMap, week)) return;
          const benchParam = playerSimParams(benchId, projectionMap, catalog[benchId], week);
          if (benchParam.mean <= 0 && starterParam.mean <= 0) return; // both effectively unpriced

          let swapWins = 0;
          for (let i = 0; i < N; i += 1) {
            // Same z as this slot in this sim -> only the swapped player changes.
            const candidateDraw = splitNormalFromZ(benchParam, zForSlot[i]);
            const swapTotal = baseTotal[i] - drawForSlot[i] + candidateDraw;
            if (swapTotal > oppTotal[i]) swapWins += 1;
            else if (swapTotal === oppTotal[i]) swapWins += 0.5;
          }
          const newWinProb = swapWins / N;
          const newMean = baseMean - starterParam.mean + benchParam.mean;

          userSwaps.push({
            slotIndex,
            slotLabel,
            starterId,
            benchId,
            starterMean: Number(starterParam.mean.toFixed(1)),
            benchMean: Number(benchParam.mean.toFixed(1)),
            deltaWinProb: Number(((newWinProb - baseWinProb) * 100).toFixed(1)),
            resultingWinProb: Number((newWinProb * 100).toFixed(1)),
            resultingMoneyline: probToAmerican(newWinProb),
            resultingProjection: Number(newMean.toFixed(1)),
          });
        });
      });
    }

  }

  // Phase 1: per-player week-specific means for EVERY rostered player in the
  // league (not just the user's team), so both lineups — yours AND your
  // opponent's — display our model's week value instead of falling
  // back to the provider's number.
  for (const id of new Set(teams.flatMap((t) => t.players))) {
    const dist = playerDistribution(id, projectionMap, catalog[id], week);
    playerMeans[id] = {
      mean: Number(dist.mean.toFixed(1)),
      stdev: Number(dist.stdev.toFixed(1)),
      unpriced: dist.unpriced,
      zeroed: dist.zeroed,
      derived: projectionMap.get(id)?.derived ?? false,
    };
  }

  // ── season futures: simulate the remaining schedule ──
  const futures = simulateSeason({ league, teams, scheduleWeeks, week, projectionMap, catalog, slotLabels, seed,
    priorFinalMatchups: prepared.priorFinalMatchups });

  // ── the user's line for every scheduled week (Season tab schedule) ──
  // Same replacement levels the futures sim uses, so a future week where a
  // starter is on bye (or an empty required slot) is priced as if the manager
  // streams the waiver-level replacement, not a 0.
  const replacementFor = replacementLevels(teams, projectionMap, catalog);
  const weeklyLines = [];
  const userTeamForWeekly = teams.find((t) => t.isUser);
  const weeklyRng = mulberry32((seed ^ 0x85ebca6b) >>> 0);
  if (userTeamForWeekly) {
    for (const entry of scheduleWeeks ?? []) {
      const mine = entry.matchups.find(
        (m) => m.rosterId === userTeamForWeekly.rosterId && m.matchupId != null,
      );
      if (!mine) continue;
      const theirs = entry.matchups.find(
        (m) => m.matchupId === mine.matchupId && m.rosterId !== mine.rosterId,
      );
      if (!theirs) continue;

      const oppTeam = teamsByRoster.get(theirs.rosterId);
      const opponentName = teamsByRoster.get(theirs.rosterId)?.teamName ?? `Roster ${theirs.rosterId}`;
      const isCurrent = entry.week === week;

      // Current week: the ACTUAL set lineup (what you're really starting).
      // Future weeks: the OPTIMAL lineup (byes auto-benched). Both include the
      // full bench so you can compare starters vs bench for that week.
      const myAssign = isCurrent
        ? actualAssign(mine.starters, slotLabels)
        : optimalAssign(userTeamForWeekly.players, slotLabels, projectionMap, catalog, entry.week);
      const oppAssign = isCurrent
        ? actualAssign(theirs.starters, slotLabels)
        : optimalAssign(oppTeam?.players ?? [], slotLabels, projectionMap, catalog, entry.week);
      const my = rosterDetail(myAssign, userTeamForWeekly.players, projectionMap, catalog, entry.week);
      const opp = rosterDetail(oppAssign, oppTeam?.players ?? [], projectionMap, catalog, entry.week);

      let moneyline, winProb, projection, opponentProjection, note;
      const currentLine = isCurrent ? lines.find((line) => line.matchupId === mine.matchupId) : null;
      const currentSide = currentLine?.sides?.[String(userTeamForWeekly.rosterId)];
      const opponentSide = currentLine?.sides?.[String(theirs.rosterId)];
      if (currentSide && opponentSide) {
        // Current week: headline is the live matchup line (your actual lineup).
        moneyline = currentSide.moneyline;
        winProb = currentSide.winProbability;
        projection = currentSide.projection;
        opponentProjection = opponentSide.projection;
        note = 'Live line, your current lineup.';
      } else {
        // Future week: optimal lineup vs optimal lineup, player-level sim, with
        // bye/empty required slots filled at the streamable replacement level
        // (same as the futures sim) so a bye doesn't crater the projection.
        const myStreamed = streamedLineupParams(userTeamForWeekly.players, slotLabels, projectionMap, catalog, entry.week, replacementFor);
        const oppStreamed = streamedLineupParams(oppTeam?.players ?? [], slotLabels, projectionMap, catalog, entry.week, replacementFor);
        const wp = simulateMatchupWinProb(myStreamed, oppStreamed, weeklyRng);
        moneyline = probToAmerican(wp);
        winProb = Number((wp * 100).toFixed(1));
        projection = Number(sumMeans(myStreamed).toFixed(1));
        opponentProjection = Number(sumMeans(oppStreamed).toFixed(1));
        note = 'Optimal lineups (bye/empty slots filled at replacement), simulated player-by-player.';
      }

      /* THIS WEEK, PRICED AS IF BOTH MANAGERS FIELDED THEIR BEST LINEUP.
         Future weeks are already optimal-vs-optimal above; the current week is
         deliberately the line for the lineup you have actually set. This is the
         hypothetical beside it: what the price would be if you fixed yours AND
         he fixed his. Both, because optimising only your side prices a mistake
         the opponent has not made yet and reads as free win probability.

         Three things keep it honest:

         COMMON RANDOM NUMBERS. Both runs are seeded identically, so the same
         draws price both lineups and the difference is the lineup change rather
         than sim noise. A lineup that is already optimal returns exactly zero,
         which a second independent sim could not do: at MATCHUP_SIMS it would
         wander a few tenths either way and invent movement that is not there.

         ITS OWN STREAM. Seeded apart from weeklyRng, because consuming that one
         here would shift every future week's draws and silently reprice the
         whole Season tab.

         NO STREAMING. Future weeks fill a bye or an empty slot at replacement
         level, on the reasoning that you would pick somebody up by then. You
         cannot do that for a game this week, so this prices the best lineup
         actually fieldable from the roster as it stands, and an unfillable slot
         is the zero it really is.

         A DELTA, not a price. The caller applies it to the displayed win
         probability, the same anchoring the waiver card uses, so the two
         numbers on screen can never disagree about where the line is now. */
      let optimal = null;
      if (isCurrent) {
        const startersOf = (assign) => assign.map((a) => a.playerId).filter(Boolean);
        const myBest = optimalAssign(userTeamForWeekly.players, slotLabels, projectionMap, catalog, entry.week);
        const oppBest = optimalAssign(oppTeam?.players ?? [], slotLabels, projectionMap, catalog, entry.week);
        const myBestIds = startersOf(myBest);
        const oppBestIds = startersOf(oppBest);
        const crnSeed = (seed ^ 0x27d4eb2d) >>> 0;
        const winProbFor = (mineIds, theirIds) =>
          simulateMatchupWinProb(
            starterParams(mineIds, projectionMap, catalog, entry.week),
            starterParams(theirIds, projectionMap, catalog, entry.week),
            mulberry32(crnSeed),
          );
        const asSet = winProbFor(mine.starters, theirs.starters);
        const atBest = winProbFor(myBestIds, oppBestIds);
        const bestDetail = rosterDetail(myBest, userTeamForWeekly.players, projectionMap, catalog, entry.week);
        const oppBestDetail = rosterDetail(oppBest, oppTeam?.players ?? [], projectionMap, catalog, entry.week);
        optimal = {
          deltaWinProb: Number(((atBest - asSet) * 100).toFixed(1)),
          projection: Number(teamDistribution(myBestIds, projectionMap, catalog, entry.week).mean.toFixed(1)),
          opponentProjection: Number(teamDistribution(oppBestIds, projectionMap, catalog, entry.week).mean.toFixed(1)),
          yourStarters: bestDetail.starters,
          opponentStarters: oppBestDetail.starters,
        };
      }

      weeklyLines.push({
        week: entry.week,
        opponentRosterId: theirs.rosterId,
        opponentName,
        moneyline,
        winProb,
        projection,
        opponentProjection,
        note,
        isCurrent,
        yourStarters: my.starters,
        yourBench: my.bench,
        opponentStarters: opp.starters,
        opponentBench: opp.bench,
        optimal,
      });
    }
  }

  // ── real Draft Wrapped (computed, not fiction) ──
  const draftWrapped = computeDraftWrapped({
    league,
    teams,
    draftPicks: ctx.draftPicks ?? null,
    projectionMap,
    distByRoster,
    scheduleWeeks,
    week,
    catalog,
    slotLabels,
    replacementFor,
  });

  // ── market movers: real FA claim + trade lanes, priced ──
  const movers = computeMovers({
    league,
    teams,
    matchups,
    projections: active.projections,
    projectionMap,
    distByRoster,
    scheduleWeeks,
    week,
    catalog,
    seed,
    overlay,
    // The user's displayed matchup win% — the waiver card anchors its "before"
    // to this exact value so it matches the matchup tab and the biggest-edge card.
    userDisplayWinProb,
  });

  // ── scoring honesty ──
  const basis = active.meta?.scoringBasis ?? 'ppr';
  let scoringNote = null;
  if (league.hasCustomScoring) {
    scoringNote = `Priced at ${basis.toUpperCase()} projections; your league has custom scoring.`;
  } else if (league.scoringFamily !== basis) {
    scoringNote = `Priced at ${basis.toUpperCase()} projections; your league is ${league.scoringFamily.toUpperCase()}.`;
  }

  return {
    available: true,
    projectionVersion: active.version,
    computedAt: Date.now(),
    inputsHash,
    week,
    scoringNote,
    lines,
    userSwaps,
    playerMeans,
    futures,
    weeklyLines,
    draftWrapped,
    movers,
    leagueMedian: leagueMedianDistribution(distByRoster),
  };
}

/** Median team distribution across the league (honest stand-in opponent). */
function leagueMedianDistribution(distByRoster) {
  const dists = [...distByRoster.values()].sort((a, b) => a.mean - b.mean);
  if (dists.length === 0) return { mean: 100, sigma: 25 };
  const mid = dists[Math.floor(dists.length / 2)];
  return { mean: Number(mid.mean.toFixed(1)), sigma: Number(mid.sigma.toFixed(1)) };
}

const GRADE_SCALE = [
  [1.15, 'A+'], [1.08, 'A'], [1.04, 'A-'], [1.0, 'B+'],
  [0.96, 'B'], [0.92, 'B-'], [0.88, 'C+'], [0, 'C'],
];

/**
 * Draft Wrapped, computed from the league's real draft:
 * - boldest pick = the user's biggest reach vs the model's overall rank
 * - roster grade = user's projected starter points vs the league median
 */
function computeDraftWrapped({ league, teams, draftPicks, projectionMap, distByRoster, scheduleWeeks, week, catalog, slotLabels, replacementFor }) {
  if (!draftPicks || draftPicks.length === 0) return null;

  const userTeam = teams.find((t) => t.isUser);
  if (!userTeam) return null;

  // model overall rank: every projected player sorted by mean
  const ranked = [...projectionMap.values()].sort((a, b) => b.mean - a.mean);
  const modelRank = new Map(ranked.map((p, i) => [p.playerId, i + 1]));

  const userPicks = draftPicks.filter((p) => p.rosterId === userTeam.rosterId);
  let boldest = null;
  let unpricedPicks = 0;

  for (const pick of userPicks) {
    const rank = modelRank.get(pick.playerId);
    if (rank === undefined) {
      unpricedPicks += 1;
      continue;
    }
    const reach = rank - pick.pickNo; // positive = drafted above the model
    if (!boldest || reach > boldest.reach) {
      boldest = {
        playerId: pick.playerId,
        name: catalog[pick.playerId]?.name ?? `Player ${pick.playerId}`,
        pickNo: pick.pickNo,
        reach,
      };
    }
  }

  // roster grade: projected starter points vs league median
  const totals = teams
    .map((t) => distByRoster.get(t.rosterId)?.mean ?? 0)
    .sort((a, b) => a - b);
  const median = totals.length
    ? (totals[Math.floor((totals.length - 1) / 2)] + totals[Math.ceil((totals.length - 1) / 2)]) / 2
    : 1;
  const userMean = distByRoster.get(userTeam.rosterId)?.mean ?? 0;
  const ratio = median > 0 ? userMean / median : 1;
  const grade = GRADE_SCALE.find(([min]) => ratio >= min)?.[1] ?? 'C';

  // toughest / easiest scheduled week by opponent strength
  let toughest = null;
  let easiest = null;
  const teamsByRoster = new Map(teams.map((t) => [t.rosterId, t]));
  for (const entry of scheduleWeeks ?? []) {
    const mine = entry.matchups.find((m) => m.rosterId === userTeam.rosterId && m.matchupId != null);
    if (!mine) continue;
    const theirs = entry.matchups.find(
      (m) => m.matchupId === mine.matchupId && m.rosterId !== mine.rosterId,
    );
    if (!theirs) continue;
    const oppTeam = teamsByRoster.get(theirs.rosterId);
    if (!oppTeam) continue;
    // Full player-level sim (same as the schedule), byes filled at replacement.
    const dwRng = mulberry32((0x1234567 ^ entry.week) >>> 0);
    const meParams = streamedLineupParams(userTeam.players, slotLabels, projectionMap, catalog, entry.week, replacementFor);
    const oppParams = streamedLineupParams(oppTeam.players, slotLabels, projectionMap, catalog, entry.week, replacementFor);
    const winProb = simulateMatchupWinProb(meParams, oppParams, dwRng);
    const row = {
      week: entry.week,
      opponent: teamsByRoster.get(theirs.rosterId)?.teamName ?? `Roster ${theirs.rosterId}`,
      odds: probToAmerican(winProb),
      winProb: Number((winProb * 100).toFixed(1)),
    };
    if (!toughest || row.winProb < toughest.winProb) toughest = row;
    if (!easiest || row.winProb > easiest.winProb) easiest = row;
  }

  return {
    teamName: userTeam.teamName,
    leagueName: league.name,
    grade,
    ratio: Number(ratio.toFixed(3)),
    boldestPick: boldest,
    unpricedPicks,
    totalPicks: userPicks.length,
    toughestWeek: toughest,
    easiestWeek: easiest,
  };
}

export function tradeLaneMatchesPricedResult(lane, priced) {
  if (!priced?.available || !priced.you || !priced.them) return false;
  const youGain = roundTradeDelta(priced.you.valueDelta ?? 0);
  const themGain = roundTradeDelta(priced.them.valueDelta ?? 0);
  return (
    roundTradeDelta(lane.valueGain ?? 0) === youGain &&
    roundTradeDelta(lane.partnerGain ?? 0) === themGain &&
    (lane.verdict == null || lane.verdict === priced.verdict) &&
    (lane.acceptanceProbability == null || lane.acceptanceProbability === priced.acceptance?.probability) &&
    (lane.valueGap == null || lane.valueGap === priced.valueGap)
  );
}

export function roundTradeDelta(value = 0) {
  return Number((value ?? 0).toFixed(1));
}

export function starterImpactBand(delta = 0) {
  const rounded = roundTradeDelta(delta);
  if (rounded > 0.5) return 'upgrade';
  if (rounded < -0.5) return 'downgrade';
  return 'flat';
}

function titleOddsDelta(lane) {
  return americanToProb(lane.titleOddsAfter ?? 0) - americanToProb(lane.titleOddsBefore ?? 0);
}

export function rankTradeLanes(lanes) {
  return [...lanes].sort((a, b) => {
    const titleDelta = Number(titleOddsDelta(b) >= 0) - Number(titleOddsDelta(a) >= 0);
    if (titleDelta !== 0) return titleDelta;
    const strictDelta = Number(b.framing === 'both_upgrade') - Number(a.framing === 'both_upgrade');
    if (strictDelta !== 0) return strictDelta;
    return (b.score ?? 0) - (a.score ?? 0);
  });
}

export function laneAcceptReasons({ opp, give, get, priced, catalog, framing = 'both_upgrade' }) {
  const youGain = roundTradeDelta(priced.you?.valueDelta ?? 0);
  const themGain = roundTradeDelta(priced.them?.valueDelta ?? 0);
  const names = (ids) => ids.map((id) => catalog[id]?.name ?? `Player ${id}`).join(' + ');

  if (titleOddsDelta({
    titleOddsBefore: priced.you?.titleBefore,
    titleOddsAfter: priced.you?.titleAfter,
  }) < 0) {
    return ['Weekly points improve. Title odds dip.'];
  }

  if (priced.volatilityReason) {
    return [priced.volatilityReason];
  }

  if (framing === 'near_fair_you_win') {
    const cost = themGain >= 0 ? 'nothing this week' : `${Math.abs(themGain).toFixed(1)} pts/wk`;
    return [
      `Costs ${opp.teamName} ${cost}; you add ${youGain.toFixed(1)}.`,
      `${opp.teamName}'s lineup stays flat; your starters gain ${youGain.toFixed(1)}.`,
      `Low-cost ask for ${opp.teamName}; you add ${youGain.toFixed(1)} this week.`,
    ];
  }

  if (starterImpactBand(themGain) === 'upgrade') {
    return [
      `${opp.teamName} upgrades starters by ${themGain.toFixed(1)} pts/wk; you add ${youGain.toFixed(1)}.`,
      `Both starters move: ${opp.teamName} +${themGain.toFixed(1)}, you +${youGain.toFixed(1)}.`,
      `Your lineup gains ${youGain.toFixed(1)} while ${opp.teamName} gains ${themGain.toFixed(1)}.`,
    ];
  }

  if (priced.bestPlayer?.toThem) {
    return [
      `${opp.teamName} gets the best player (${priced.bestPlayer.name}); you add ${youGain.toFixed(1)} pts/wk.`,
      `Best player goes their way; your starters gain ${youGain.toFixed(1)}.`,
      `${opp.teamName} gets the headline name; you get ${youGain.toFixed(1)} pts/wk.`,
    ];
  }

  return [
    `${names(get)} adds ${youGain.toFixed(1)} pts/wk to your starters.`,
    `You add ${youGain.toFixed(1)} with ${names(get)}.`,
    `${names(get)} is the weekly upgrade; ${names(give)} is the ask.`,
  ];
}

/**
 * Off-season market movers, priced in title-odds movement:
 *  1. best free-agent claim that upgrades a user starter slot
 *  2. best mutually-positive 1-for-1 trade lane against a real roster
 */
export function computeMovers(ctx) {
  const { league, teams, matchups, projections, projectionMap, distByRoster, week, catalog, seed, userDisplayWinProb = null } = ctx;
  const userTeam = teams.find((t) => t.isUser);
  if (!userTeam) return [];
  // Redraft-value movers are misleading in dynasty/keeper, where youth and
  // picks carry the value Franco's weekly model doesn't price yet.
  if (league.leagueType && league.leagueType !== 'redraft') return [];

  const slotLabels = (league.rosterPositions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));
  const rostered = new Set(teams.flatMap((t) => t.players));
  const movers = [];

  // 1) waiver / free-agent claim — priced on THIS WEEK's win probability.
  // The matchup tab is a this-week view, so the claim answers "which free agent
  // most raises my chance to win THIS week": fill an empty slot, beat a bye'd or
  // injured starter, a favorable streamer. Priced on the SAME per-player
  // asymmetric matchup sim as the headline line and the biggest-edge swaps.
  // (Season title odds are the wrong metric here — over a full year any single
  // add is fungible, e.g. a specific kicker ~ the one you'd stream, so it always
  // read ~0%.)
  // A candidate's projected points THIS week. If he has a week grid that does NOT
  // include this week, he is NOT playing this week -> 0. Do not fall back to his
  // season mean, which would let a player whose only grid entry is an ELAPSED week
  // (e.g. a wk1 emergency starter no longer in the lineup) spike a future-week claim
  // -- the "add Cooper Rush -> ~100% to win this week" bug. No grid at all (snapshot
  // fallback) -> the plain season mean, as before.
  const weekMeanOf = (id) => {
    const proj = projectionMap.get(id);
    const weekly = proj?.weekly ?? {};
    if (Object.keys(weekly).length > 0) {
      const v = weekly[week] ?? weekly[String(week)];
      return v != null ? Number(v) : 0;
    }
    return playerDistribution(id, projectionMap, catalog[id], week).mean;
  };

  // Your opponent this week (or the league-median team in the preseason). Use
  // the ACTUAL set lineups the matchup tab prices — no replacement fill, so an
  // empty slot (you have no kicker) genuinely scores 0 this week.
  const userMatchup = matchups.find((m) => m.rosterId === userTeam.rosterId && m.matchupId != null);
  const oppMatchup = userMatchup
    ? matchups.find((m) => m.matchupId === userMatchup.matchupId && m.rosterId !== userTeam.rosterId)
    : null;
  const oppTeam = oppMatchup ? teams.find((t) => t.rosterId === oppMatchup.rosterId) : null;
  const oppStarters = oppMatchup?.starters?.length ? oppMatchup.starters : (oppTeam?.starters ?? []);
  const oppParams = oppStarters.length
    ? starterParams(oppStarters, projectionMap, catalog, week)
    : (() => {
        const d = leagueMedianDistribution(distByRoster);
        return { players: [{ mean: d.mean, sigmaUp: d.sigma, sigmaDown: d.sigma }] };
      })();

  // Your lineup slot by slot, INCLUDING empty required slots. Built from the full
  // roster via the optimal assignment so an unfilled K/DEF (you own none yet) is a
  // real mean-0 target. Critical: the provider strips '0' placeholders out of
  // `starters`, so an empty slot disappears from that array entirely — mapping over
  // it would hide the missing kicker/defense and drop it from the waiver search.
  const userLineup = optimalLineup(userTeam.players, slotLabels, projectionMap, catalog, week).lineup;
  const currentByIndex = userLineup.map((e) => e.playerId); // null for an unfilled slot
  const starterSlots = userLineup.map((entry, i) => ({
    index: i,
    slot: entry.slot,
    mean: entry.projection ?? 0,
    playerId: entry.playerId ?? null,
  }));

  let bestClaim = null;
  for (const candidate of projections) {
    if (rostered.has(candidate.playerId)) continue;
    if (!['QB', 'RB', 'WR', 'TE', 'K', 'DEF'].includes(candidate.position)) continue;
    // Never suggest a depth-chart backup. A QB2 who out-projects a QB1 in one
    // slice is noise (he barely plays); Franco's depth_rank is the truth source.
    if (candidate.depthRank != null && candidate.depthRank >= 2) continue;
    // A free agent whose game has already kicked off can't be added/started this week.
    if (isPlayerLocked(candidate.playerId, catalog, ctx.lockedTeams, projectionMap, week)) continue;
    let target = null;
    for (const s of starterSlots) {
      if (!slotAllows(s.slot, candidate.position)) continue;
      // A LOCKED starter (already played -- e.g. a Thursday-game bust) can't be dropped,
      // so never target him. This is the midweek-waiver bug: without it, a played starter
      // pinned to a low actual score reads as the weakest slot and gets "replaced".
      if (isPlayerLocked(s.playerId, catalog, ctx.lockedTeams, projectionMap, week)) continue;
      if (target == null || s.mean < target.mean) target = s;
    }
    if (!target) continue; // no legal slot for this position
    const gain = weekMeanOf(candidate.playerId) - target.mean;
    if (gain <= 0) continue; // must project MORE than the starter it would replace (win% gate below decides)
    if (!bestClaim || gain > bestClaim.gain) {
      bestClaim = { candidate, gain, targetIndex: target.index, slot: target.slot };
    }
  }

  if (bestClaim) {
    // Before = your current lineup as priced now. After = that same lineup with
    // the claim dropped into that slot (fills the empty spot, or replaces the
    // weakest current starter it beats). Empty slots (null) drop out of the sim.
    const baseStarterIds = currentByIndex.filter(Boolean);
    const afterStarterIds = currentByIndex
      .map((id, i) => (i === bestClaim.targetIndex ? bestClaim.candidate.playerId : id))
      .filter(Boolean);
    const baseParams = starterParams(baseStarterIds, projectionMap, catalog, week);
    const afterParams = starterParams(afterStarterIds, projectionMap, catalog, week);
    // Common random numbers: draw the opponent's totals ONCE and reuse them for
    // before and after, so the win-prob delta is the swap, not sim noise.
    const N = MATCHUP_SIMS;
    const oppRng = mulberry32((seed ^ 0x51ed270b) >>> 0);
    const oppTotals = new Float64Array(N);
    for (let i = 0; i < N; i += 1) {
      let s = 0;
      for (const p of oppParams.players) s += splitNormalDraw(p, oppRng);
      oppTotals[i] = s;
    }
    const winProbVs = (params) => {
      const r = mulberry32((seed ^ 0x9e3779b9) >>> 0);
      let wins = 0;
      for (let i = 0; i < N; i += 1) {
        let s = 0;
        for (const p of params.players) s += splitNormalDraw(p, r);
        if (s > oppTotals[i]) wins += 1;
        else if (s === oppTotals[i]) wins += 0.5;
      }
      return wins / N;
    };
    // CRN delta: same opponent + same current-lineup draws, only the claimed
    // slot changes — so this is the pure effect of the add, not sim noise.
    const baseCrn = winProbVs(baseParams);
    const afterCrn = winProbVs(afterParams);
    const delta = afterCrn - baseCrn; // TRUE CRN delta (may be <= 0); NOT clamped, so the gate below can see a non-improving add
    // Anchor the shown "before" to the EXACT win% the matchup tab displays (same
    // seeded sim as the headline line), then apply the CRN delta. So the card
    // reads "30.5% -> 30.5%+gain", consistent with the matchup and biggest-edge.
    const beforeWinProb = userDisplayWinProb != null ? userDisplayWinProb : baseCrn;
    const afterWinProb = Math.min(1, Math.max(0, beforeWinProb + delta));
    // Surface the claim ONLY when it actually RAISES your win probability by a visible
    // amount -- the displayed 0.1%-rounded odds must tick up. This replaces the old
    // arbitrary "+2 projected pts" floor (a player disliked): a claim now qualifies by
    // out-projecting the starter (gain > 0 above) AND moving the win%, not by a fixed
    // point margin. A pure sideways/negative add (delta rounds to +0.0% or is negative)
    // is not worth a waiver move, so it is suppressed.
    const beforeTenths = Math.round(beforeWinProb * 1000);
    const afterTenths = Math.round(afterWinProb * 1000);
    if (afterTenths > beforeTenths) {
      movers.push({
        kind: 'waiver',
        headline: `Claim ${bestClaim.candidate.name} off waivers`,
        detail: `Starts at ${bestClaim.candidate.position} this week (+${bestClaim.gain.toFixed(1)} pts to your lineup)`,
        playerId: bestClaim.candidate.playerId,
        valueGain: Number(bestClaim.gain.toFixed(1)),
        weekly: true,
        titleOddsBefore: probToAmerican(beforeWinProb),
        titleOddsAfter: probToAmerican(afterWinProb),
      });
    }
  }

  return movers;
}

/** Sum a team's simulated score for a week: each starter drawn from their CI. */
function drawTeamScore(params, rng) {
  if (!params || !params.players) return 0;
  let s = 0;
  for (const p of params.players) s += splitNormalDraw(p, rng);
  return s;
}

/**
 * Independent RNG seed per (base, sim, week, rosterId). Because every team-week's
 * draw uses its own stream, changing ONE team's roster leaves every other team's
 * draws byte-identical between two runs with the same base seed — that's the
 * common-random-numbers that makes trade-analyzer deltas stable (not sim noise).
 */
function streamSeed(base, sim, week, rosterId) {
  let h = base >>> 0;
  h = Math.imul(h ^ (sim + 0x9e3779b9), 2654435761) >>> 0;
  h = Math.imul(h ^ (week + 0x85ebca6b), 2246822519) >>> 0;
  h = Math.imul(h ^ (rosterId + 0xc2b2ae35), 3266489917) >>> 0;
  return (h ^ (h >>> 15)) >>> 0;
}

/** Team score for a (sim, week, rosterId) drawn from its own CRN stream. */
function drawTeamScoreCRN(params, base, sim, week, rosterId) {
  if (!params || !params.players) return 0;
  const rng = mulberry32(streamSeed(base, sim, week, rosterId));
  let s = 0;
  for (const p of params.players) s += splitNormalDraw(p, rng);
  return s;
}

function nextPow2(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/** Order-free key for a pairing, so a result is found whichever side is listed first. */
function pairKey(a, b) {
  return [String(a), String(b)].sort().join('|');
}

/**
 * Playoff games that have actually been played, from the finished weeks the league
 * context already fetches (`priorFinalMatchups`: every week after the last one in
 * the records, which in the postseason is every finished playoff week).
 *
 * Returns week -> pairKey -> { winner, points: { rosterId: pts } }. Keyed by the PAIR
 * rather than a bracket slot so it is seed-independent: runBracket and bracketView
 * look up whichever two teams meet in a playoff week, and if those two actually
 * played that week the real winner advances instead of a simulated one. Without
 * this, a finished round 1 kept being re-simulated and eliminated teams kept title
 * odds. Consolation games never match a bracket pairing, so they are ignored. A tie
 * is left to the sim (the provider's tiebreak is unknown).
 */
export function playoffActuals(priorFinalMatchups, playoffWeeks) {
  const out = new Map();
  const weeks = new Set(playoffWeeks ?? []);
  for (const [w, rows] of Object.entries(priorFinalMatchups ?? {})) {
    const wk = Number(w);
    if (!weeks.has(wk)) continue;
    const byMatchup = new Map();
    for (const row of rows ?? []) {
      if (row?.matchupId == null) continue;
      byMatchup.set(row.matchupId, [...(byMatchup.get(row.matchupId) ?? []), row]);
    }
    const games = new Map();
    for (const pair of byMatchup.values()) {
      if (pair.length !== 2) continue;
      const [x, y] = pair;
      const px = Number(x.points);
      const py = Number(y.points);
      if (!Number.isFinite(px) || !Number.isFinite(py) || px === py) continue;
      games.set(pairKey(x.rosterId, y.rosterId), {
        winner: String(px > py ? x.rosterId : y.rosterId),
        points: { [String(x.rosterId)]: px, [String(y.rosterId)]: py },
      });
    }
    if (games.size > 0) out.set(wk, games);
  }
  return out;
}

/**
 * Standard (non-reseeding) single-elimination bracket seed order for a bracket of
 * `size` (a power of two): 1 & 2 on opposite halves, so winner(1v8) meets
 * winner(4v5), etc. size=4 -> [1,4,2,3]; size=8 -> [1,8,4,5,2,7,3,6].
 */
function standardBracketSeeds(size) {
  if (size <= 1) return [1];
  const half = standardBracketSeeds(size / 2);
  const out = [];
  for (const s of half) {
    out.push(s);
    out.push(size + 1 - s);
  }
  return out;
}

// Iteration count for the LIVE season engine (fewer than SEASON_SIMS: the live
// number refreshes every ~30s, so ±1% Monte-Carlo noise is fine and it keeps the
// per-cycle cost + baseline memory low at scale).
export const LIVE_SIMS = 2500;

/**
 * The first week the sim must simulate: everything below it is already in each team's
 * record (counted once via the seed), everything at/above it is undecided. Derived from
 * games-recorded (see the long note in seasonSetup) so a week is never both recorded AND
 * re-simulated. Exported so a CONDITIONED sim can pin it to the UNFORCED baseline: forcing
 * a result (leverage/predictor) increments one team's record, which would otherwise push
 * gamesRecorded -- and startWeek -- a week forward and silently drop the rest of the
 * current week from the conditioned book (the "losing keeps my odds flat in week 2" bug).
 */
export function seasonStartWeek({ teams, week, league }) {
  const displayWeek = Number.isFinite(week) ? week : 1;
  const gamesRecorded = Math.max(0, ...(teams ?? []).map((t) => {
    const r = t.record;
    if (!r) return NaN;
    const g = (r.wins ?? 0) + (r.losses ?? 0) + (r.ties ?? 0);
    return Number.isFinite(g) ? g : NaN;
  }));
  const lastScored = Number.isFinite(league?.lastScoredWeek) ? league.lastScoredWeek : (week - 1);
  return Number.isFinite(gamesRecorded)
    ? gamesRecorded + 1
    : Math.max(displayWeek, (lastScored ?? (week - 1)) + 1);
}

/** Shared season setup used by simulateSeason, computeSeasonBaseline and the
 *  live engine — so seeding/bracket/params logic never drifts between them. */
function seasonSetup({ league, teams, scheduleWeeks, week, projectionMap, catalog, slotLabels, forcedBracket, priorFinalMatchups, startWeek: startWeekOverride }) {
  const regularWeeks = league.regularSeasonWeeks ?? 14;
  const playoffTeams = Math.min(league.playoffTeams ?? 6, teams.length);
  const playoffWeekStart = league.playoffWeekStart ?? (regularWeeks + 1);
  const rosterIds = teams.map((t) => t.rosterId);
  // First undecided week (see seasonStartWeek). A CONDITIONED sim pins it to the UNFORCED
  // baseline via startWeekOverride, so crediting a forced win doesn't push this team's
  // record -- and the start week -- a week ahead of everyone else, which would drop the
  // rest of the current week from the conditioned book.
  const startWeek = Number.isFinite(startWeekOverride)
    ? startWeekOverride
    : seasonStartWeek({ teams, week, league });
  const remaining = (scheduleWeeks ?? []).filter((w) => w.week >= startWeek && w.week <= regularWeeks);

  const bracketSize = nextPow2(Math.max(1, playoffTeams));
  const rounds = Math.max(1, Math.round(Math.log2(bracketSize)));
  const bracketOrder = standardBracketSeeds(bracketSize);
  const playoffWeeks = [];
  for (let r = 0; r < rounds; r += 1) playoffWeeks.push(playoffWeekStart + r);

  const divisionOf = new Map(teams.map((t) => [t.rosterId, t.division ?? null]));
  const divisionsEnabled =
    (league.divisions ?? 0) >= 2 &&
    teams.some((t) => t.division != null) &&
    league.divisionWinnerPriority !== false;
  const playoffReseed = league.playoffReseed === true;

  const replacementFor = replacementLevels(teams, projectionMap, catalog);
  const weeksNeeded = new Set([...remaining.map((w) => w.week), ...playoffWeeks]);
  const paramsBy = new Map();
  for (const t of teams) {
    const m = new Map();
    // A pending trade does not process until `tradeEffectiveWeek` (a player already
    // done with his current game holds the whole deal until next week — see
    // analyzeTrade/priceTrade). Weeks BEFORE that use the team's PRE-trade roster and
    // starters (`playersBefore`/`startersBefore`), because the traded players are still
    // on their old teams until the swap goes live; weeks AT/AFTER use the post-trade
    // roster already in `players`/`starters`. Teams with no pending trade leave
    // tradeEffectiveWeek unset and behave exactly as before (fully backward-compatible).
    const teWk = Number.isFinite(t.tradeEffectiveWeek) ? t.tradeEffectiveWeek : null;
    for (const wk of weeksNeeded) {
      const preTrade = teWk != null && wk < teWk;
      let players = preTrade ? (t.playersBefore ?? t.players) : t.players;
      // Deferred IR-return drop: an actually-stashed injured player freed an
      // active slot so an uneven trade needed no drop while he sat; the player
      // who takes his spot when he returns is removed from that week onward.
      if (!preTrade && t.dropSchedule) {
        players = players.filter((id) => {
          const dw = t.dropSchedule[String(id)];
          return !(dw != null && wk >= dw);
        });
      }
      const starters = preTrade ? (t.startersBefore ?? t.starters) : t.starters;
      // Current (ongoing) week: the team's ACTUAL set starters — the user controls
      // this week, so an empty slot scores 0. Every future/playoff week: the optimal
      // lineup with byes/empty slots filled at replacement level. This is the same
      // current-vs-future split the weekly lines make, so per-game odds, Futures and
      // the Predictor all price a week the same way.
      m.set(wk, wk === week
        ? starterParams(starters, projectionMap, catalog, wk)
        : streamedLineupParams(players, slotLabels, projectionMap, catalog, wk, replacementFor));
    }
    paramsBy.set(t.rosterId, m);
  }
  return {
    regularWeeks, playoffTeams, rosterIds, remaining, playoffWeeks, paramsBy,
    playoff: {
      playoffTeams, playoffWeeks, bracketOrder, divisionOf, divisionsEnabled, playoffReseed, forcedBracket,
      actualResults: playoffActuals(priorFinalMatchups, playoffWeeks),
    },
  };
}

/** Standings + top-K seeding (division-aware). Returns { standings, seeded }. */
function seedStandings(rosterIds, wins, pf, coin, playoff) {
  const ranked = [...rosterIds].sort(
    (x, y) =>
      (wins.get(y) - wins.get(x)) ||
      (pf.get(y) - pf.get(x)) ||
      (coin.get(y) - coin.get(x)),
  );
  let standings = ranked;
  if (playoff.divisionsEnabled) {
    const wonDiv = new Set();
    const winners = [];
    for (const id of ranked) {
      const d = playoff.divisionOf.get(id);
      if (d != null && !wonDiv.has(d)) {
        wonDiv.add(d);
        winners.push(id);
      }
    }
    const winnerSet = new Set(winners);
    standings = [...winners, ...ranked.filter((id) => !winnerSet.has(id))];
  }
  return { standings, seeded: standings.slice(0, playoff.playoffTeams) };
}

/** Single-elim bracket (reseed or fixed). drawScore(rosterId, wk) -> team score.
 *  playoff.forcedBracket (optional) maps "round:idx" -> winner rosterId (round and
 *  idx 0-based); a matchup the user has picked uses that winner instead of drawing,
 *  while every unpicked matchup still simulates — so the Predictor can condition the
 *  title on a partially-clicked-through bracket. */
function runBracket(seeded, playoff, drawScore) {
  const { playoffTeams, playoffWeeks, bracketOrder, playoffReseed, forcedBracket, actualResults } = playoff;
  // Forced winner for matchup (round, idx) between a and b, else null. A game that was
  // actually played (actualResults) wins over everything; then the user's pick, only
  // honored when the pick is actually one of the two teams in that matchup.
  const forcedWin = (round, idx, a, b) => {
    const played = actualResults?.get(playoffWeeks[Math.min(round, playoffWeeks.length - 1)])?.get(pairKey(a, b));
    if (played) return String(a) === played.winner ? a : b;
    if (!forcedBracket) return null;
    const w = forcedBracket[`${round}:${idx}`];
    if (w == null) return null;
    const s = String(w);
    return String(a) === s ? a : String(b) === s ? b : null;
  };
  if (playoffReseed) {
    let survivors = seeded.map((id, i) => ({ id, seed: i + 1 }));
    let r = 0;
    while (survivors.length > 1) {
      const wk = playoffWeeks[Math.min(r, playoffWeeks.length - 1)];
      survivors.sort((x, y) => x.seed - y.seed);
      const byes = nextPow2(survivors.length) - survivors.length;
      const advancing = survivors.slice(0, byes);
      const playing = survivors.slice(byes);
      for (let i = 0; i < playing.length / 2; i += 1) {
        const hi = playing[i];
        const lo = playing[playing.length - 1 - i];
        const forced = forcedWin(r, i, hi.id, lo.id);
        const winId = forced != null ? forced : (drawScore(hi.id, wk) >= drawScore(lo.id, wk) ? hi.id : lo.id);
        advancing.push(winId === hi.id ? hi : lo);
      }
      survivors = advancing;
      r += 1;
    }
    return survivors[0]?.id ?? null;
  }
  let alive = bracketOrder.map((s) => (s <= playoffTeams ? seeded[s - 1] : null));
  let r = 0;
  while (alive.length > 1) {
    const wk = playoffWeeks[Math.min(r, playoffWeeks.length - 1)];
    const next = [];
    for (let i = 0; i < alive.length; i += 2) {
      const a = alive[i];
      const b = alive[i + 1];
      if (a == null && b == null) next.push(null);
      else if (a == null) next.push(b);
      else if (b == null) next.push(a);
      else {
        const forced = forcedWin(r, i / 2, a, b);
        next.push(forced != null ? forced : (drawScore(a, wk) >= drawScore(b, wk) ? a : b));
      }
    }
    alive = next;
    r += 1;
  }
  return alive[0];
}

/**
 * The bracket as a renderable, pick-through view (NOT a sim): each round's
 * matchups with both sides + seeds, the winner where the user has forced one, and
 * `null` where it is still pending. Future rounds only materialize once the current
 * one is fully picked (their teams are unknown until then). Mirrors runBracket's
 * structure exactly, so the "round:idx" keys the client sends back as forcedBracket
 * line up with what the sim forces.
 */
/** A played game's bracket fields: `final` (locked, not the user's to pick) + the real scores. */
function finalOf(played) {
  return played ? { final: true, points: played.points } : {};
}

export function bracketView(seeded, playoff) {
  const { playoffTeams, playoffWeeks, bracketOrder, playoffReseed, forcedBracket, actualResults } = playoff;
  const wkOf = (r) => playoffWeeks[Math.min(r, playoffWeeks.length - 1)];
  const playedOf = (round, a, b) => actualResults?.get(wkOf(round))?.get(pairKey(a, b)) ?? null;
  // A played game's real winner first (same rule as runBracket), then the user's pick.
  const forcedWin = (round, idx, a, b) => {
    const played = playedOf(round, a, b);
    if (played) return String(a) === played.winner ? a : b;
    if (!forcedBracket) return null;
    const w = forcedBracket[`${round}:${idx}`];
    if (w == null) return null;
    const s = String(w);
    return String(a) === s ? a : String(b) === s ? b : null;
  };
  const seeds = seeded.map((id, i) => ({ rosterId: String(id), seed: i + 1 }));
  const rounds = [];
  let champion = null;

  if (playoffReseed) {
    let survivors = seeded.map((id, i) => ({ id, seed: i + 1 }));
    let r = 0;
    while (survivors.length > 1) {
      survivors.sort((x, y) => x.seed - y.seed);
      const byes = nextPow2(survivors.length) - survivors.length;
      const advancing = survivors.slice(0, byes);
      const playing = survivors.slice(byes);
      const matchups = [];
      let pending = false;
      for (let i = 0; i < playing.length / 2; i += 1) {
        const hi = playing[i];
        const lo = playing[playing.length - 1 - i];
        const forced = forcedWin(r, i, hi.id, lo.id);
        matchups.push({ round: r, idx: i, week: wkOf(r),
          a: { rosterId: String(hi.id), seed: hi.seed }, b: { rosterId: String(lo.id), seed: lo.seed },
          winnerRosterId: forced != null ? String(forced) : null,
          ...finalOf(playedOf(r, hi.id, lo.id)) });
        if (forced != null) advancing.push(forced === hi.id ? hi : lo);
        else pending = true;
      }
      rounds.push({ round: r, week: wkOf(r), matchups });
      if (pending) return { seeds, rounds, champion };
      survivors = advancing;
      r += 1;
    }
    champion = survivors.length === 1 ? String(survivors[0].id) : null;
    return { seeds, rounds, champion };
  }

  let alive = bracketOrder.map((s) => (s <= playoffTeams ? { id: seeded[s - 1], seed: s } : null));
  let r = 0;
  while (alive.filter(Boolean).length > 1) {
    const next = [];
    const matchups = [];
    let pending = false;
    for (let i = 0; i < alive.length; i += 2) {
      const a = alive[i];
      const b = alive[i + 1];
      if (a == null && b == null) { next.push(null); continue; }
      if (a == null) { next.push(b); continue; }        // bye advances
      if (b == null) { next.push(a); continue; }         // bye advances
      const forced = forcedWin(r, i / 2, a.id, b.id);
      matchups.push({ round: r, idx: i / 2, week: wkOf(r),
        a: { rosterId: String(a.id), seed: a.seed }, b: { rosterId: String(b.id), seed: b.seed },
        winnerRosterId: forced != null ? String(forced) : null,
        ...finalOf(playedOf(r, a.id, b.id)) });
      if (forced != null) next.push(forced === a.id ? a : b);
      else { next.push(null); pending = true; }
    }
    rounds.push({ round: r, week: wkOf(r), matchups });
    if (pending) return { seeds, rounds, champion };
    alive = next;
    r += 1;
  }
  const last = alive.filter(Boolean);
  champion = last.length === 1 ? String(last[0].id) : null;
  return { seeds, rounds, champion };
}

/**
 * The deterministic playoff bracket for a DECIDED regular season, ready to render
 * and click through. Seeds come from the teams' current records via the same
 * sim-invariant tiebreak the sim uses, so the bracket matches the odds. `ctx`
 * carries the (optional) forcedBracket, so the view reflects the picks so far.
 * Only meaningful when the regular season is fully decided (seeding deterministic).
 */
export function playoffBracket(ctx) {
  const { teams, seed = 1 } = ctx;
  const setup = seasonSetup(ctx);
  const { rosterIds, playoff } = setup;
  const wins = new Map(teams.map((t) => [t.rosterId, t.record?.wins ?? 0]));
  const pf = new Map(teams.map((t) => [t.rosterId, t.pointsFor ?? 0]));
  const coin = new Map(rosterIds.map((id) => [id, mulberry32(streamSeed(seed, 0, 0, id))()]));
  const { seeded } = seedStandings(rosterIds, wins, pf, coin, playoff);
  const view = bracketView(seeded, playoff);
  return { ...view, playoffTeams: playoff.playoffTeams, reseed: playoff.playoffReseed === true };
}

/** Shared per-team result mapping for simulateSeason + simulateSeasonLive. */
function buildSeasonResult(teams, agg) {
  const { sims, regularWeeks, playoffCounts, titleCounts, winSums, seedSums, currentWeekWins, currentWeekTeams } = agg;
  const totalGames = regularWeeks;
  return teams.map((t) => {
    const playoffProb = playoffCounts.get(t.rosterId) / sims;
    const titleProb = titleCounts.get(t.rosterId) / sims;
    const projWinsExact = winSums.get(t.rosterId) / sims;
    const projWins = Number(projWinsExact.toFixed(1));
    const projLosses = Number(Math.max(0, totalGames - projWinsExact).toFixed(1));
    return {
      rosterId: t.rosterId,
      teamName: t.teamName,
      record: t.record,
      isUser: t.isUser,
      projWins,
      projLosses,
      projRecord: `${Math.round(projWinsExact)}-${Math.max(0, totalGames - Math.round(projWinsExact))}`,
      expWins: Number((winSums.get(t.rosterId) / sims).toFixed(2)),
      playoffProb: Number((playoffProb * 100).toFixed(1)),
      playoffClinched: playoffProb >= 0.999,
      playoffOdds: probToAmerican(playoffProb),
      titleProb: Number((titleProb * 100).toFixed(1)),
      championOdds: probToAmerican(titleProb),
      avgSeed: Number((seedSums.get(t.rosterId) / sims).toFixed(1)),
      weekWinProb: currentWeekTeams.has(t.rosterId)
        ? Number(((currentWeekWins.get(t.rosterId) / sims) * 100).toFixed(1))
        : null,
    };
  });
}

/** Group a week's matchups into [aRosterId, bRosterId] pairs. */
function weekPairs(weekEntry) {
  const byMatchup = new Map();
  (weekEntry?.matchups ?? []).forEach((m) => {
    if (m.matchupId == null) return;
    const list = byMatchup.get(m.matchupId) ?? [];
    list.push(m);
    byMatchup.set(m.matchupId, list);
  });
  const pairs = [];
  byMatchup.forEach((pair) => {
    if (pair.length === 2) pairs.push([pair[0].rosterId, pair[1].rosterId]);
  });
  return pairs;
}

/**
 * Season Monte Carlo for the Futures tab: simulates the rest of the regular
 * season player-by-player (each team fielding its OPTIMAL lineup that week), then
 * seeds a real bracket and simulates the playoffs. Returns per-team playoff %,
 * championship %, average final seed, and projected record.
 */
/** What a team-week's score draw depends on, besides (seed, sim, week, rosterId): the
 *  starters' distributions, in draw order. Two runs with the same signature draw the
 *  same scores, bit for bit. */
function paramsSignature(params) {
  if (!params || !params.players) return 'none';
  let sig = '';
  for (const p of params.players) sig += `${p.mean},${p.sigmaDown},${p.sigmaUp};`;
  return sig;
}

/**
 * `scoreCache` (optional, a Map shared by a set of runs on ONE league context):
 * a team-week's simulated scores depend only on its starters' distributions and its
 * own random stream, so they are computed once and reused by every run that leaves
 * that team-week unchanged. A trade changes two teams; the other ten teams' scores,
 * for every sim and every week, are the baseline's. Evaluating a trade then costs
 * the two traded teams' draws plus the standings and bracket, instead of the whole
 * league again. Results are identical to an uncached run (same values, same order
 * of arithmetic). `cacheWrite` stores what this run computes (the baseline does).
 */
export function simulateSeason(ctx) {
  const { teams, week, seed = 1, sims = SEASON_SIMS, scoreCache = null, cacheWrite = false, perSim = false } = ctx;
  const setup = seasonSetup(ctx);
  const { regularWeeks, rosterIds, remaining, paramsBy, playoff } = setup;
  const paramsFor = (id, wk) => paramsBy.get(id)?.get(wk);
  // perSim: keep every simulated season's outcome per team (made playoffs, won title,
  // wins, final standing) so the trade tools can put a confidence interval on each
  // number. Off for pricing/hub runs (no cost there).
  const outcome = perSim
    ? new Map(rosterIds.map((id) => [id, {
      playoff: new Uint8Array(sims), title: new Uint8Array(sims),
      wins: new Float32Array(sims), seed: new Uint8Array(sims),
    }]))
    : null;

  let scoreOf = (id, wk, sim) => drawTeamScoreCRN(paramsFor(id, wk), seed, sim, wk, id);
  if (scoreCache) {
    const weeks = [...new Set([...remaining.map((w) => w.week), ...(playoff.playoffWeeks ?? [])])];
    const table = new Map();
    for (const id of rosterIds) {
      const byWeek = new Map();
      for (const wk of weeks) {
        const params = paramsFor(id, wk);
        const key = `${seed}|${sims}|${id}|${wk}|${paramsSignature(params)}`;
        let scores = scoreCache.get(key);
        if (!scores) {
          scores = new Float64Array(sims);
          for (let sim = 0; sim < sims; sim += 1) scores[sim] = drawTeamScoreCRN(params, seed, sim, wk, id);
          if (cacheWrite) scoreCache.set(key, scores);
        }
        byWeek.set(wk, scores);
      }
      table.set(id, byWeek);
    }
    scoreOf = (id, wk, sim) => {
      const scores = table.get(id)?.get(wk);
      return scores ? scores[sim] : drawTeamScoreCRN(paramsFor(id, wk), seed, sim, wk, id);
    };
  }

  const playoffCounts = new Map(rosterIds.map((id) => [id, 0]));
  const titleCounts = new Map(rosterIds.map((id) => [id, 0]));
  const winSums = new Map(rosterIds.map((id) => [id, 0]));
  const seedSums = new Map(rosterIds.map((id) => [id, 0]));
  const currentWeekWins = new Map(rosterIds.map((id) => [id, 0]));
  const currentWeekTeams = new Set();

  // Hoisted out of the per-sim loop: none of these depend on `sim`. (The pairings were
  // rebuilt, and the tiebreak coin re-derived, on every one of the sims.)
  const startWins = teams.map((t) => [t.rosterId, t.record?.wins ?? 0]);
  const startPf = teams.map((t) => [t.rosterId, t.pointsFor ?? 0]);
  const pairsByWeek = remaining.map((weekEntry) => ({ week: weekEntry.week, pairs: weekPairs(weekEntry) }));
  // Tiebreak for exact wins+PF ties. Sim-INVARIANT (no `sim` term): a fixed per-team
  // value so a tie resolves the same way in every sim. Otherwise a per-sim coin flips
  // seeds ~50/50 on ties — mainly forced-point ties in the Predictor, and (with
  // divisions) a flipped division winner cascades the whole seed block — keeping a
  // fully-decided season off 0/100. Exact ties are astronomically rare in a real
  // simulated season (float PF), so this barely touches Futures.
  const coin = new Map(rosterIds.map((id) => [id, mulberry32(streamSeed(seed, 0, 0, id))()]));
  const wins = new Map();
  const pf = new Map();

  for (let sim = 0; sim < sims; sim += 1) {
    for (const [id, w] of startWins) wins.set(id, w);
    for (const [id, p] of startPf) pf.set(id, p);

    for (const weekEntry of pairsByWeek) {
      for (const [aId, bId] of weekEntry.pairs) {
        const sa = scoreOf(aId, weekEntry.week, sim);
        const sb = scoreOf(bId, weekEntry.week, sim);
        pf.set(aId, (pf.get(aId) ?? 0) + sa);
        pf.set(bId, (pf.get(bId) ?? 0) + sb);
        if (sa > sb) wins.set(aId, wins.get(aId) + 1);
        else if (sb > sa) wins.set(bId, wins.get(bId) + 1);
        if (weekEntry.week === week) {
          currentWeekTeams.add(aId);
          currentWeekTeams.add(bId);
          if (sa > sb) currentWeekWins.set(aId, currentWeekWins.get(aId) + 1);
          else if (sb > sa) currentWeekWins.set(bId, currentWeekWins.get(bId) + 1);
        }
      }
    }

    rosterIds.forEach((id) => winSums.set(id, winSums.get(id) + wins.get(id)));
    const { standings, seeded } = seedStandings(rosterIds, wins, pf, coin, playoff);
    standings.forEach((id, i) => seedSums.set(id, seedSums.get(id) + (i + 1)));
    seeded.forEach((id) => playoffCounts.set(id, playoffCounts.get(id) + 1));
    const champion = runBracket(seeded, playoff, (id, wk) => scoreOf(id, wk, sim));
    if (champion != null) titleCounts.set(champion, titleCounts.get(champion) + 1);
    if (outcome) {
      standings.forEach((id, i) => {
        const o = outcome.get(id);
        o.seed[sim] = i + 1;
        o.wins[sim] = wins.get(id);
      });
      for (const id of seeded) outcome.get(id).playoff[sim] = 1;
      if (champion != null && outcome.has(champion)) outcome.get(champion).title[sim] = 1;
    }
  }

  const result = buildSeasonResult(teams, { sims, regularWeeks, playoffCounts, titleCounts, winSums, seedSums, currentWeekWins, currentWeekTeams });
  if (outcome) {
    // Not enumerable: never serialized into an API response by accident.
    for (const r of result) Object.defineProperty(r, 'perSim', { value: outcome.get(r.rosterId), enumerable: false });
  }
  return result;
}

/**
 * 95% confidence intervals for a trade, from the per-sim outcomes of the before and
 * after runs. The two runs play the SAME simulated seasons (same random draws), so the
 * CHANGE is measured season by season: its interval comes from the spread of the
 * per-season differences, which is much tighter than comparing two separate intervals
 * (their errors move together and largely cancel). Returns half-widths in the units
 * shown: probabilities in percentage points, wins in wins, seed in places.
 */
const Z95 = 1.959964;
function halfWidth(values) {
  const n = values.length;
  if (n < 2) return 0;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += values[i];
  mean /= n;
  let ss = 0;
  for (let i = 0; i < n; i += 1) ss += (values[i] - mean) ** 2;
  return Z95 * Math.sqrt(ss / (n - 1)) / Math.sqrt(n);
}
function diffHalfWidth(before, after) {
  const n = Math.min(before.length, after.length);
  const d = new Float64Array(n);
  for (let i = 0; i < n; i += 1) d[i] = after[i] - before[i];
  return halfWidth(d);
}
export function tradeConfidence(b, a) {
  if (!b || !a) return null;
  const round = (x, k) => Number(x.toFixed(k));
  const one = (key, scale, digits) => ({
    before: round(halfWidth(b[key]) * scale, digits),
    after: round(halfWidth(a[key]) * scale, digits),
    delta: round(diffHalfWidth(b[key], a[key]) * scale, digits),
  });
  const t = one('title', 100, 2);
  const p = one('playoff', 100, 2);
  const w = one('wins', 1, 2);
  const s = one('seed', 1, 2);
  return {
    before: { titleProb: t.before, playoffProb: p.before, expWins: w.before, avgSeed: s.before },
    after: { titleProb: t.after, playoffProb: p.after, expWins: w.after, avgSeed: s.after },
    delta: { titleProb: t.delta, playoffProb: p.delta, expWins: w.delta, avgSeed: s.delta },
  };
}

/**
 * Rest-of-season projected points a trade moves: every player sent and received
 * (IR players included -- their out-weeks are already 0 in the weekly projections),
 * summed over `weeks`. The +/- is a 95% range from each player's weekly projection
 * interval (floor/ceiling = an 80% band), treating weeks and players as independent.
 */
const Z80_RANGE = 1.2815515594;
export function rosPointsLine(ids, projectionMap, weeks) {
  let total = 0;
  let variance = 0;
  for (const id of ids) {
    const p = projectionMap.get(id) ?? projectionMap.get(String(id));
    const weekly = p?.weekly ?? {};
    const ci = p?.weeklyCI ?? {};
    for (const w of weeks) {
      const mean = Number(weekly[w] ?? weekly[String(w)] ?? 0) || 0;
      total += mean;
      const band = ci[w] ?? ci[String(w)];
      const lo = Number(band?.floor);
      const hi = Number(band?.ceiling);
      const sigma = Number.isFinite(lo) && Number.isFinite(hi) && hi > lo ? (hi - lo) / (2 * Z80_RANGE) : 0;
      variance += sigma * sigma;
    }
  }
  return { points: total, variance };
}
export function tradeValueLine(give, get, projectionMap, weeks) {
  const sent = rosPointsLine(give, projectionMap, weeks);
  const got = rosPointsLine(get, projectionMap, weeks);
  const r = (x) => Number(x.toFixed(1));
  return {
    sent: r(sent.points), sentRange: r(Z95 * Math.sqrt(sent.variance)),
    received: r(got.points), receivedRange: r(Z95 * Math.sqrt(got.variance)),
    net: r(got.points - sent.points), netRange: r(Z95 * Math.sqrt(sent.variance + got.variance)),
  };
}

/**
 * LIVE engine, part 1: precompute the reusable BASELINE for a league — for each of
 * `sims` iterations, every team's wins + points-for from all weeks AFTER the
 * current one (deterministic given the seed, so stable while a game plays), plus
 * the current-week pairings and the playoff-week params the live re-roll needs.
 * Computed once (e.g. off the 6h reprice); reused by every 30s live update.
 */
export function computeSeasonBaseline(ctx) {
  const { teams, week, seed = 1, sims = LIVE_SIMS } = ctx;
  const setup = seasonSetup(ctx);
  const { regularWeeks, rosterIds, remaining, playoffWeeks, paramsBy, playoff } = setup;
  const paramsFor = (id, wk) => paramsBy.get(id)?.get(wk);
  const futureWeeks = remaining.filter((w) => w.week !== week);

  // Futures are stored as FLAT TYPED ARRAYS, not an array of `sims` Maps of
  // {wins,pf} per roster. The old shape cached ~sims*R tiny objects PER LEAGUE and,
  // held across every cached baseline, dominated live-mode heap (and OOM'd the box
  // at scale). Same values, indexed [sim*R + rosterIndex]; wins are small ints,
  // pf stays float64 so standings/tiebreaks are bit-identical to before.
  const R = rosterIds.length;
  const idIndex = new Map(rosterIds.map((id, i) => [id, i]));
  const futWins = new Int16Array(sims * R);
  const futPf = new Float64Array(sims * R);
  const _w = new Float64Array(R);
  const _p = new Float64Array(R);
  for (let sim = 0; sim < sims; sim += 1) {
    _w.fill(0);
    _p.fill(0);
    for (const weekEntry of futureWeeks) {
      for (const [aId, bId] of weekPairs(weekEntry)) {
        const ai = idIndex.get(aId);
        const bi = idIndex.get(bId);
        const sa = drawTeamScoreCRN(paramsFor(aId, weekEntry.week), seed, sim, weekEntry.week, aId);
        const sb = drawTeamScoreCRN(paramsFor(bId, weekEntry.week), seed, sim, weekEntry.week, bId);
        _p[ai] += sa;
        _p[bi] += sb;
        if (sa > sb) _w[ai] += 1;
        else if (sb > sa) _w[bi] += 1;
      }
    }
    const off = sim * R;
    for (let ri = 0; ri < R; ri += 1) { futWins[off + ri] = _w[ri]; futPf[off + ri] = _p[ri]; }
  }
  const futures = { wins: futWins, pf: futPf, R };

  const currentEntry = remaining.find((w) => w.week === week) ?? null;
  const playoffParamsBy = new Map(
    rosterIds.map((id) => [id, new Map(playoffWeeks.map((wk) => [wk, paramsFor(id, wk)]))]),
  );

  return {
    sims, seed, week, regularWeeks, rosterIds, playoff,
    teams: teams.map((t) => ({ rosterId: t.rosterId, teamName: t.teamName, record: t.record, isUser: t.isUser })),
    base: new Map(teams.map((t) => [t.rosterId, { wins: t.record?.wins ?? 0, pf: t.pointsFor ?? 0 }])),
    futures,
    currentWeekPairs: currentEntry ? weekPairs(currentEntry) : [],
    playoffParamsBy,
  };
}

/**
 * LIVE engine, part 2: re-run the season from a cached baseline in milliseconds.
 * Only the current week is re-rolled — from each team's LIVE normal {mean,
 * variance} (from livePlayerScore-summed team distributions) — then the cached
 * future is added, teams are re-seeded, and the bracket runs. Reuses the exact
 * seeding/bracket logic as the full sim, so the odds are consistent.
 */
export function simulateSeasonLive(baseline, liveDists) {
  const { sims, seed, week, regularWeeks, rosterIds, teams, base, futures, currentWeekPairs, playoff, playoffParamsBy } = baseline;
  const playoffCounts = new Map(rosterIds.map((id) => [id, 0]));
  const titleCounts = new Map(rosterIds.map((id) => [id, 0]));
  const winSums = new Map(rosterIds.map((id) => [id, 0]));
  const seedSums = new Map(rosterIds.map((id) => [id, 0]));
  const currentWeekWins = new Map(rosterIds.map((id) => [id, 0]));
  const currentWeekTeams = new Set();

  for (let sim = 0; sim < sims; sim += 1) {
    const wins = new Map(rosterIds.map((id) => [id, base.get(id).wins]));
    const pf = new Map(rosterIds.map((id) => [id, base.get(id).pf]));

    // Current week: one normal draw per team from its LIVE distribution.
    const rng = mulberry32(streamSeed((seed ^ 0x6d2b79f5) >>> 0, sim, week, 1));
    for (const [aId, bId] of currentWeekPairs) {
      const da = liveDists.get(aId);
      const db = liveDists.get(bId);
      // Not floored at 0: a score can go negative (see splitNormalFromZ).
      const sa = da ? da.mean + Math.sqrt(Math.max(0, da.variance)) * gaussian(rng) : 0;
      const sb = db ? db.mean + Math.sqrt(Math.max(0, db.variance)) * gaussian(rng) : 0;
      pf.set(aId, pf.get(aId) + sa);
      pf.set(bId, pf.get(bId) + sb);
      currentWeekTeams.add(aId);
      currentWeekTeams.add(bId);
      if (sa > sb) { wins.set(aId, wins.get(aId) + 1); currentWeekWins.set(aId, currentWeekWins.get(aId) + 1); }
      else if (sb > sa) { wins.set(bId, wins.get(bId) + 1); currentWeekWins.set(bId, currentWeekWins.get(bId) + 1); }
    }

    const off = sim * futures.R;
    for (let ri = 0; ri < rosterIds.length; ri += 1) {
      const id = rosterIds[ri];
      wins.set(id, wins.get(id) + futures.wins[off + ri]);
      pf.set(id, pf.get(id) + futures.pf[off + ri]);
    }

    rosterIds.forEach((id) => winSums.set(id, winSums.get(id) + wins.get(id)));
    // Tiebreak for exact wins+PF ties. Sim-INVARIANT (no `sim` term): a fixed per-team
    // value so a tie resolves the same way in every sim. Otherwise a per-sim coin flips
    // seeds ~50/50 on ties — mainly forced-point ties in the Predictor, and (with
    // divisions) a flipped division winner cascades the whole seed block — keeping a
    // fully-decided season off 0/100. Exact ties are astronomically rare in a real
    // simulated season (float PF), so this barely touches Futures.
    const coin = new Map(rosterIds.map((id) => [id, mulberry32(streamSeed(seed, 0, 0, id))()]));
    const { standings, seeded } = seedStandings(rosterIds, wins, pf, coin, playoff);
    standings.forEach((id, i) => seedSums.set(id, seedSums.get(id) + (i + 1)));
    seeded.forEach((id) => playoffCounts.set(id, playoffCounts.get(id) + 1));
    // A playoff round being played RIGHT NOW (postseason: the current week is a
    // playoff week, so currentWeekPairs above is empty) draws from each team's LIVE
    // distribution -- otherwise the live futures re-ran the bracket off the pregame
    // projection and never moved while the playoff games played. Later rounds (and
    // any team with no live dist) keep the cached pregame params.
    const drawPlayoff = (id, wk) => {
      const d = wk === week ? liveDists.get(id) : null;
      if (d) {
        const prng = mulberry32(streamSeed((seed ^ 0x2545f491) >>> 0, sim, wk, Number(id) || 0));
        return d.mean + Math.sqrt(Math.max(0, d.variance)) * gaussian(prng);
      }
      return drawTeamScoreCRN(playoffParamsBy.get(id)?.get(wk), seed, sim, wk, id);
    };
    const champion = runBracket(seeded, playoff, drawPlayoff);
    if (champion != null) titleCounts.set(champion, titleCounts.get(champion) + 1);
  }

  return buildSeasonResult(teams, { sims, regularWeeks, playoffCounts, titleCounts, winSums, seedSums, currentWeekWins, currentWeekTeams });
}

/**
 * LIVE engine, part 3: the projection inputs the live cycle needs — the pregame
 * projectionMap (with any user overlay) and the deterministic seed — built the
 * SAME way priceLeague builds them, so the baseline + live futures line up with
 * the static sim. No liveLocks: the current week is re-rolled from the game clock,
 * not locked. Returns null off-season (no projections).
 */
export function buildLiveProjectionInputs(ctx) {
  const active = ctx.projections ?? getActiveProjections();
  if (!active) return null;
  const { league, teams, week, overlay } = ctx;
  const slotLabels = (league.rosterPositions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));
  const projectionMap = new Map(active.projections.map((p) => [p.playerId, p]));
  applyOverlay(projectionMap, overlay);
  const inputsHash = computeInputsHash({ projectionVersion: active.version, teams, week, overlay: overlay ?? null });
  const seed = parseInt(computeSeedHash({ teams, week, overlay }).slice(0, 8), 16);
  return { projectionMap, slotLabels, seed, version: active.version };
}

/**
 * LIVE engine, part 4: compute the live overlay for one league in one cycle.
 *  - builds each team's LIVE distribution from starters (pregame projection scaled
 *    by the game clock + points already scored),
 *  - closed-form win% for every current-week matchup (the same {moneyline,
 *    winProbability, projection, spread, total} line shape as the static price),
 *  - simulateSeasonLive off the cached baseline for the full futures.
 * `live` supplies the per-player resolvers the engine stays decoupled from:
 *   pointsForPlayer(id) -> points scored so far, fForPlayer(id) -> fraction remaining.
 * Returns { at, week, sides:{matchupId:{rosterId:lineFields}}, futures }.
 */
export function priceLiveOverlay(ctx, inputs, live, baseline) {
  const { teams, matchups, week, catalog } = ctx;
  const { projectionMap } = inputs;
  const pointsForPlayer = live.pointsForPlayer ?? (() => 0);
  const fForPlayer = live.fForPlayer ?? (() => 1);

  // Per-player live scores { current, projected, variance, f }, then the team
  // {mean, variance} as their sum. Computed once and reused for BOTH the matchup
  // math and the per-player row UI (`players`), so they can never drift.
  // D/ST use the blend mean, not additive (they're scored live from a decaying
  // ceiling — 0 pts allowed ≈ top bracket at kickoff); both ESPN and Sleeper
  // normalize a team defense to position 'DEF'.
  const isDef = (id) => catalog[id]?.position === 'DEF';
  const liveDistByRoster = new Map();
  const players = {};
  for (const t of teams) {
    const scores = buildLivePlayerScores(
      t.starters,
      (id) => playerDistribution(id, projectionMap, catalog[id], week),
      (id) => pointsForPlayer(id),
      (id) => fForPlayer(id),
      isDef,
    );
    let mean = 0;
    let variance = 0;
    for (const [id, s] of Object.entries(scores)) {
      mean += s.projected;
      variance += s.variance;
      // Rounded to 1dp for the client; `current` = points scored so far,
      // `projected` = live projected final total (position-aware mean).
      players[id] = {
        current: Number(s.current.toFixed(1)),
        projected: Number(s.projected.toFixed(1)),
      };
    }
    liveDistByRoster.set(t.rosterId, { mean, variance });

    // Bench players get a DISPLAY-only live score, added to `players` for the
    // per-player rows but NOT summed into the team distribution above -- so the
    // win% and futures sim are completely unaffected (bench never counts). Without
    // this a benched player whose game is over or who is ruled OUT shows a stale 0
    // projection next to his real current points; here his f=0 gives him a
    // projected final = current points, exactly like a locked starter.
    const benchIds = (t.players ?? []).filter((id) => !(t.starters ?? []).includes(id));
    const benchScores = buildLivePlayerScores(
      benchIds,
      (id) => playerDistribution(id, projectionMap, catalog[id], week),
      (id) => pointsForPlayer(id),
      (id) => fForPlayer(id),
      isDef,
    );
    for (const [id, s] of Object.entries(benchScores)) {
      players[id] = {
        current: Number(s.current.toFixed(1)),
        projected: Number(s.projected.toFixed(1)),
      };
    }
  }

  const byMatchup = new Map();
  matchups.forEach((m) => {
    if (m.matchupId == null) return;
    const list = byMatchup.get(m.matchupId) ?? [];
    list.push(m);
    byMatchup.set(m.matchupId, list);
  });

  const sides = {};
  byMatchup.forEach((pair, matchupId) => {
    if (pair.length !== 2) return;
    const [a, b] = pair;
    const da = liveDistByRoster.get(a.rosterId);
    const db = liveDistByRoster.get(b.rosterId);
    if (!da || !db) return;
    const distA = { mean: da.mean, sigma: Math.sqrt(da.variance) };
    const distB = { mean: db.mean, sigma: Math.sqrt(db.variance) };
    const wpA = closedFormWinProb(da, db);
    sides[matchupId] = {
      [a.rosterId]: lineFromDistributions(distA, distB, wpA),
      [b.rosterId]: lineFromDistributions(distB, distA, 1 - wpA),
    };
  });

  const futures = baseline ? simulateSeasonLive(baseline, liveDistByRoster) : null;
  return { at: Date.now(), week, sides, futures, players };
}

/**
 * Starter value of every player on a roster over the given weeks = the sum of
 * their own projection in the weeks they'd be IN the optimal starting lineup.
 * A player who never starts scores 0; your only kicker scores every week (so he's
 * protected); a bye week just contributes 0 that week. This is the coherent drop
 * metric — it drops your least-used bench player, NOT a redundant star.
 */
/**
 * Starter value-over-replacement: for each week, build the optimal lineup and
 * credit each starter max(0, week mean − positional replacement). A slot filled
 * below replacement is worth 0 (you'd stream the replacement instead).
 */
function starterVOR(teamPlayers, slotLabels, projectionMap, catalog, weeks, replacementFor) {
  const orderedSlots = flexLastSlots(slotLabels);
  const val = new Map(teamPlayers.map((id) => [id, 0]));
  for (const w of weeks) {
    const pool = teamPlayers
      .map((id) => ({ id, position: catalog[id]?.position, mean: playerDistribution(id, projectionMap, catalog[id], w).mean }))
      .filter((p) => p.position);
    const used = new Set();
    for (const slot of orderedSlots) {
      let best = null;
      for (const p of pool) {
        if (used.has(p.id)) continue;
        if (!slotAllows(slot, p.position)) continue;
        if (!best || p.mean > best.mean) best = p;
      }
      if (best) {
        used.add(best.id);
        const vor = Math.max(0, best.mean - replacementFor(best.position));
        val.set(best.id, (val.get(best.id) ?? 0) + vor);
      }
    }
  }
  return val;
}

/** A player's total value over replacement across the weeks (regardless of
 *  starting) — their worth as a depth/hold asset. */
function standaloneVOR(playerId, projectionMap, catalog, weeks, replacementFor) {
  const pos = catalog[playerId]?.position;
  let v = 0;
  for (const w of weeks) {
    const mean = playerDistribution(playerId, projectionMap, catalog[playerId], w).mean;
    v += Math.max(0, mean - replacementFor(pos));
  }
  return v;
}

// A benched player is worth ~half their standalone value-over-replacement (only
// helps on a bye/injury/matchup).
const BENCH_WEIGHT = 0.5;

/**
 * Iteratively drop the lowest keep-score player, where keep-score = points OVER
 * REPLACEMENT while starting + half the standalone value-over-replacement as
 * depth. Backups (a second K/DEF, a waiver-level skill player) fall out
 * naturally when a higher-VOR player needs the roster spot.
 *
 * Feasibility protection (user rule, 2026-09-25): never drop a player whose
 * removal leaves a starting slot the roster can no longer fill -- your ONLY
 * kicker, ONLY defense, only QB. A real manager keeps one of each. Only when
 * EVERY candidate would break the lineup does the lowest keep-score go anyway
 * (the analyzer then flags the lineup as illegal).
 */
export function chooseDrops(teamPlayers, droppableIds, n, slotLabels, projectionMap, catalog, weeks, replacementFor) {
  const drops = [];
  let pool = [...teamPlayers];
  const droppable = new Set(droppableIds.map(String));
  for (let k = 0; k < n; k += 1) {
    const starter = starterVOR(pool, slotLabels, projectionMap, catalog, weeks, replacementFor);
    // Full credit for value while STARTING, plus half credit for value in the
    // weeks the player would only be depth (standalone − starter). This avoids
    // double-counting a starter's own weeks, so a low-VOR sole kicker doesn't
    // out-score a higher-VOR bench skill player.
    const keepScore = (id) => {
      const sv = starter.get(id) ?? 0;
      const total = standaloneVOR(id, projectionMap, catalog, weeks, replacementFor);
      return sv + BENCH_WEIGHT * Math.max(0, total - sv);
    };
    let worst = null;
    let worstScore = Infinity;
    let fallback = null;
    let fallbackScore = Infinity;
    const legalNow = canFieldLineup(pool, slotLabels, catalog);
    for (const id of pool) {
      if (!droppable.has(String(id))) continue;
      const score = keepScore(id);
      if (score < fallbackScore) { fallbackScore = score; fallback = id; }
      // Protect a player the lineup can't do without (only when it's legal now).
      if (legalNow && !canFieldLineup(pool.filter((p) => p !== id), slotLabels, catalog)) continue;
      if (score < worstScore) { worstScore = score; worst = id; }
    }
    if (worst == null) worst = fallback;
    if (worst == null) break;
    drops.push(worst);
    pool = pool.filter((id) => id !== worst);
    droppable.delete(String(worst));
  }
  return drops;
}

/**
 * Trade analyzer: swap the given players between the user and a partner, enforce
 * roster limits (marginal-value drops), then re-run the season Monte Carlo with
 * the SAME seed (common random numbers) and report the change in playoff %,
 * championship %, average seed, and expected wins — for both sides.
 */
/** Current-week win% delta between two season-sim rows (null when unavailable). */
function weekWinProbDelta(after, before) {
  if (after == null || after.weekWinProb == null || before == null || before.weekWinProb == null) return null;
  return Number((after.weekWinProb - before.weekWinProb).toFixed(1));
}

/**
 * The week a trade takes effect. Real leagues hold a trade until every player in it
 * has finished his current-week game, so the swap can only go live once the
 * furthest-along player's week is done — and by then that week is dead for the WHOLE
 * deal (nobody's current-week points can move to a new team). We read this straight
 * from the projection grid, which the pipeline trims per team by kickoff (the played
 * team's current-week row is dropped the morning after its game). So a traded player
 * who still HAS the current week in his grid has not played (his side can go this
 * week), and one whose current week is gone has played (his side waits to next week).
 * target_start = max over all traded players of that per-player next-startable week —
 * every player in the deal is then valued from the same week, so a Thursday player
 * (already done) and a Monday player (yet to play) are never on mismatched bases.
 * A player on his NFL BYE this week also lacks the current-week key, but he has not
 * played: pass `catalog` and his byeWeek tells the two apart, so a trade made during a
 * traded player's bye still goes live this week. (Without it, every trade involving a
 * bye player was pushed a week, and this week's win% never moved: user 2026-10-07.)
 */
export function tradeEffectiveWeek(tradedIds, projectionMap, week, catalog = null) {
  let ts = week;
  for (const id of tradedIds) {
    const proj = projectionMap.get(id) ?? projectionMap.get(String(id));
    const weekly = proj?.weekly ?? {};
    // Only a POPULATED grid can tell us a player already played (his current-week row
    // was trimmed). An empty/absent grid (snapshot fallback, synthetic tests) tells us
    // nothing, so we assume not-yet-played and leave the trade effective this week.
    const hasGrid = Object.keys(weekly).length > 0;
    const hasCurrent = weekly[week] != null || weekly[String(week)] != null;
    // Or the scoreboard already has his game FINAL (pinned by pinLeagueActuals)
    // before the pipeline has trimmed the week: same thing, he has played.
    const lockedNow = proj?.lockedWeekly?.[week] != null || proj?.lockedWeekly?.[String(week)] != null;
    // The ESPN provider leaves byeWeek empty, so fall back to the team's bye from the
    // schedule (config/byes.js), the same table the bootstrap fills it from.
    const entry = catalog?.[id] ?? catalog?.[String(id)];
    const bye = entry ? (entry.byeWeek ?? byeWeekFor(entry.team)) : null;
    const onBye = bye != null && Number(bye) === Number(week);
    // A bye player is also PINNED to 0 this week (pinPlayedCurrentWeek locks anyone with
    // no current-week row), so the lock must not read as "already played" for him either.
    const startable = onBye ? week : ((hasGrid && !hasCurrent) || lockedNow ? week + 1 : week);
    if (startable > ts) ts = startable;
  }
  return ts;
}

/**
 * Sum a player's per-week projection from `fromWeek` onward. The weekly grid is in the
 * same scoring basis as seasonTotal (weekly summed == seasonTotal), so this is the
 * player's remaining-season value measured from a chosen week — used to value both
 * sides of a trade on the SAME window (weeks >= targetStart), which seasonTotal alone
 * cannot do because it is already trimmed to each player's own remaining weeks (a
 * Thursday player's played week is gone; a Monday player's is still in). Falls back to
 * seasonTotal when a grid is unavailable.
 */
export function seasonTotalFrom(proj, fromWeek) {
  const weekly = proj?.weekly;
  if (!weekly || typeof weekly !== 'object') return proj?.seasonTotal ?? 0;
  let s = 0;
  let any = false;
  for (const [k, v] of Object.entries(weekly)) {
    if (Number(k) >= fromWeek) { s += Number(v) || 0; any = true; }
  }
  return any ? s : 0;
}

/**
 * First week >= fromWeek in which a player is projected to score (weekly
 * projection > 0). null when he never scores again through lastWeek (a
 * season-ending IR stash -> a permanent free slot).
 */
function firstProjectedWeek(playerId, projectionMap, fromWeek, lastWeek) {
  const weekly = projectionMap.get(playerId)?.weekly ?? {};
  for (let w = fromWeek; w <= lastWeek; w += 1) {
    const v = weekly[w] ?? weekly[String(w)];
    if (Number(v) > 0) return w;
  }
  return null;
}

/**
 * Roster-limit drops for a team, made INJURED-RESERVE aware. A player the
 * manager has actually stashed in an ESPN/Sleeper IR slot (`team.reserve`,
 * read from the real roster -- NOT our injury sheet) does not occupy an active
 * roster spot for the weeks he is out, so an uneven trade can be absorbed with
 * NO immediate drop while he sits: each freed IR slot buys back one body. The
 * drop is DEFERRED to the week the stash RETURNS (two stashes back the same
 * week -> two drops that week). At a return week the dropped player is the
 * lowest marginal value over the remaining weeks among the players ACTIVE that
 * week -- which may be the returning IR player himself if he is the weakest.
 *
 * Returns { finalPlayers, dropSchedule, immediateDrops, deferred, totalDrops }:
 *   finalPlayers  post-trade roster minus the immediate (targetStart) drops;
 *   dropSchedule  { playerId: week } for the sim to remove each deferred drop;
 *   deferred      [{ id, week, triggerId }] for display (which return forces it).
 */
export function planIrAwareDrops({
  team, afterPlayers, droppableIds, maxRoster, targetStart, lastWeek,
  slotLabels, projectionMap, catalog, dropWeeks, replacementFor, userDropsOverride = null,
  _standingOnly = false,
}) {
  const reserveSet = new Set((team.reserve ?? []).map(String));
  // IR players the manager has stashed AND still owns after the trade.
  const stashed = afterPlayers
    .filter((id) => reserveSet.has(String(id)))
    .map((id) => ({ id, returnWeek: firstProjectedWeek(id, projectionMap, targetStart, lastWeek) }));
  // Stashes still on IR at targetStart free an active slot right now.
  const outAtStart = stashed.filter((s) => s.returnWeek == null || s.returnWeek > targetStart).length;

  const activeAtStart = afterPlayers.length - outAtStart;
  const immediateNeed = Math.max(0, activeAtStart - maxRoster);

  const droppable = new Set(droppableIds.map(String));
  // A stash still on IR at targetStart can't be an immediate drop -- dropping him
  // frees no active slot (he isn't in one). Only active players reduce the count.
  const outAtStartSet = new Set(
    stashed.filter((s) => s.returnWeek == null || s.returnWeek > targetStart).map((s) => String(s.id)),
  );
  const immediateDroppable = [...droppable].filter((id) => !outAtStartSet.has(id));
  const immediateDrops = userDropsOverride && userDropsOverride.length >= immediateNeed
    ? userDropsOverride.slice(0, immediateNeed)
    : chooseDrops(afterPlayers, immediateDroppable, immediateNeed, slotLabels, projectionMap, catalog, dropWeeks, replacementFor);
  const immediateSet = new Set(immediateDrops.map(String));
  for (const id of immediateSet) droppable.delete(id);
  let remaining = afterPlayers.filter((id) => !immediateSet.has(String(id)));

  // Each returning stash reclaims an active slot; when active exceeds the limit,
  // drop one ACTIVE player that week (earliest returns first).
  const dropSchedule = {};
  const deferred = [];
  let active = activeAtStart - immediateNeed; // == min(activeAtStart, maxRoster)
  const returns = stashed
    .filter((s) => s.returnWeek != null && s.returnWeek > targetStart)
    .sort((a, b) => a.returnWeek - b.returnWeek);
  for (const s of returns) {
    active += 1;
    // Players still on IR at this return week can't be dropped to solve an
    // active-count overflow (dropping them frees no active slot).
    const stillOut = new Set(
      stashed.filter((x) => x.returnWeek != null && x.returnWeek > s.returnWeek).map((x) => String(x.id)),
    );
    while (active > maxRoster) {
      const activeDroppable = [...droppable].filter((id) => !stillOut.has(id));
      const weeksFromReturn = dropWeeks.filter((w) => w >= s.returnWeek);
      const [drop] = chooseDrops(remaining, activeDroppable, 1, slotLabels, projectionMap, catalog, weeksFromReturn, replacementFor);
      if (drop == null) break;
      dropSchedule[String(drop)] = s.returnWeek;
      deferred.push({ id: drop, week: s.returnWeek, triggerId: s.id });
      remaining = remaining.filter((id) => String(id) !== String(drop));
      droppable.delete(String(drop));
      active -= 1;
    }
  }

  // STANDING drops are not the trade's doing. A manager with a player stashed on IR
  // and a full active roster must drop someone the week that player returns, trade or
  // no trade. Charging that to the trade is wrong twice: the panel told a manager
  // making a 1-for-1 to "drop X when Goedert returns" as if the deal caused it, and
  // the after-sim lost a player the before-sim (and the hub's odds) keep. So plan the
  // same roster with NO trade, and keep only the deferred drops beyond what he already
  // faced at each return. A deal that adds a body still shows (and simulates) its drop.
  let tradeDeferred = deferred;
  let standingCount = 0;
  if (!_standingOnly && Array.isArray(team.players)) {
    const standing = planIrAwareDrops({
      team, afterPlayers: team.players, droppableIds: team.players, maxRoster, targetStart, lastWeek,
      slotLabels, projectionMap, catalog, dropWeeks, replacementFor, _standingOnly: true,
    });
    standingCount = standing.deferred.length;
    const owed = {};
    for (const d of standing.deferred) owed[String(d.triggerId)] = (owed[String(d.triggerId)] ?? 0) + 1;
    const seen = {};
    tradeDeferred = deferred.filter((d) => {
      const k = String(d.triggerId);
      seen[k] = (seen[k] ?? 0) + 1;
      return seen[k] > (owed[k] ?? 0);
    });
  }
  const tradeSchedule = {};
  for (const d of tradeDeferred) tradeSchedule[String(d.id)] = dropSchedule[String(d.id)];

  return {
    finalPlayers: afterPlayers.filter((id) => !immediateSet.has(String(id))),
    dropSchedule: tradeSchedule,
    immediateDrops,
    immediateNeed,
    deferred: tradeDeferred,
    // drops he faces at an IR return with or without this trade (not shown, not simulated)
    standingDeferred: standingCount,
    totalDrops: immediateDrops.length + tradeDeferred.length,
  };
}

export function analyzeTrade(ctx, { partnerRosterId, give = [], get = [], userDrops = null }) {
  const active = ctx.projections ?? getActiveProjections();
  if (!active) return { available: false, reason: 'no_projections' };
  const { league, teams, week, catalog, scheduleWeeks, overlay } = ctx;
  const projectionMap = new Map(active.projections.map((p) => [p.playerId, p]));
  applyOverlay(projectionMap, overlay);

  // Pin already-played players' current week to their real score (see pinPlayedCurrentWeek):
  // the in-progress week resolves on actual results, so the absolute win%/playoff% are right.
  // The trade DELTA is unchanged -- both the before and after sims share these locks under
  // CRN -- and future weeks keep full variance (the lock is per-week).
  // Same pins as the hub's pricing (live final games included), so the "before"
  // side of every trade matches the odds the hub shows right now.
  pinLeagueActuals(projectionMap, ctx, week);

  const slotLabels = (league.rosterPositions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));
  const maxRoster = (league.rosterPositions ?? []).filter((p) => !['IR', 'TAXI'].includes(p)).length;

  const userTeam = teams.find((t) => t.isUser);
  const partnerTeam = teams.find((t) => t.rosterId === Number(partnerRosterId));
  if (!userTeam || !partnerTeam) return { available: false, reason: 'team_not_found' };

  const regularWeeks = league.regularSeasonWeeks ?? 14;
  const playoffWeekStart = league.playoffWeekStart ?? (regularWeeks + 1);
  const bracketSize = nextPow2(Math.max(1, Math.min(league.playoffTeams ?? 6, teams.length)));
  const rounds = Math.max(1, Math.round(Math.log2(bracketSize)));

  // The trade takes effect at target_start (>= current week). Everything the trade
  // touches — the roster swap and the drop valuation — is measured from that week, so
  // both sides are valued on identical weeks even mid-week when one player has played
  // and another has not.
  const targetStart = tradeEffectiveWeek([...give, ...get], projectionMap, week, catalog);
  const dropWeeks = [];
  for (let w = targetStart; w <= regularWeeks; w += 1) dropWeeks.push(w);
  for (let r = 0; r < rounds; r += 1) dropWeeks.push(playoffWeekStart + r);

  const giveSet = new Set(give.map(String));
  const getSet = new Set(get.map(String));

  // Post-trade rosters BEFORE drops.
  const userAfter = [...userTeam.players.filter((id) => !giveSet.has(String(id))), ...get];
  const partnerAfter = [...partnerTeam.players.filter((id) => !getSet.has(String(id))), ...give];

  // Roster-limit drops, valued by points over replacement, made IR-aware: a
  // player the manager has actually stashed on IR frees an active slot while
  // he's out, so an uneven trade can be absorbed with no immediate drop and the
  // drop is deferred to his return week. user's immediate drop is a suggestion.
  const replacementFor = replacementLevels(teams, projectionMap, catalog);
  const lastWeek = playoffWeekStart + rounds - 1;
  const userDroppable = userTeam.players.filter((id) => !giveSet.has(String(id)));
  const partnerDroppable = partnerTeam.players.filter((id) => !getSet.has(String(id)));
  const userPlan = planIrAwareDrops({
    team: userTeam, afterPlayers: userAfter, droppableIds: userDroppable, maxRoster,
    targetStart, lastWeek, slotLabels, projectionMap, catalog, dropWeeks, replacementFor,
    userDropsOverride: userDrops,
  });
  const partnerPlan = planIrAwareDrops({
    team: partnerTeam, afterPlayers: partnerAfter, droppableIds: partnerDroppable, maxRoster,
    targetStart, lastWeek, slotLabels, projectionMap, catalog, dropWeeks, replacementFor,
  });
  const userFinal = userPlan.finalPlayers;
  const partnerFinal = partnerPlan.finalPlayers;

  // A trade that strips your last player at a required position (e.g. your only
  // kicker) leaves an unfillable slot every week — warn rather than pretend.
  const warnings = {
    you: canFieldLineup(userFinal, slotLabels, catalog) ? null : 'This trade leaves you without a legal starting lineup (a required position, likely K or DEF, is now empty). You would need to add one off waivers.',
    partner: canFieldLineup(partnerFinal, slotLabels, catalog) ? null : `${partnerTeam.teamName} would be left without a legal lineup at a required position.`,
  };

  // Same-seed CRN comparison.
  const inputsHash = computeInputsHash({ projectionVersion: active.version, teams, week, overlay: overlay ?? null });
  const seed = parseInt(computeSeedHash({ teams, week, overlay }).slice(0, 8), 16);
  const base = { league, teams, scheduleWeeks, week, projectionMap, catalog, slotLabels, seed, priorFinalMatchups: ctx.priorFinalMatchups, scoreCache: new Map() };
  const baseline = simulateSeason({ ...base, sims: TRADE_SIMS, cacheWrite: true, perSim: true });
  // Refresh each traded team's CURRENT-WEEK starters to the best lineup its NEW roster
  // can field. Without this the sim's current week keeps the pre-trade starters (and even
  // a player you just traded away), so the this-week win% never moves no matter the deal.
  // The optimal post-trade lineup is what you'd actually start, so trading in a stud lifts
  // this week and trading one away drops it.
  const optimalStarters = (playerIds) =>
    optimalAssign(playerIds, slotLabels, projectionMap, catalog, week)
      .map((a) => a.playerId)
      .filter(Boolean);
  // The swap goes live at targetStart. Weeks before it keep the PRE-trade roster and
  // starters (carried as playersBefore/startersBefore), so a still-in-progress week is
  // played out on today's rosters — the traded-away player still scores for his old
  // team, the traded-in player still sits on his old team — and only weeks >= targetStart
  // use the post-trade roster. When targetStart == week (nobody has played yet) this is
  // identical to swapping immediately, so the normal case is unchanged.
  const tradeSwap = (t, finalPlayers, dropSchedule) => ({
    ...t,
    players: finalPlayers,
    starters: optimalStarters(finalPlayers),
    playersBefore: t.players,
    startersBefore: t.starters,
    tradeEffectiveWeek: targetStart,
    // { playerId: week } -- a deferred IR-return drop removes the player from
    // the sim roster starting that week (see simulateSeason's per-week loop).
    dropSchedule: dropSchedule && Object.keys(dropSchedule).length ? dropSchedule : null,
  });
  const tradedTeams = teams.map((t) =>
    t.rosterId === userTeam.rosterId
      ? tradeSwap(t, userFinal, userPlan.dropSchedule)
      : t.rosterId === partnerTeam.rosterId
        ? tradeSwap(t, partnerFinal, partnerPlan.dropSchedule)
        : t,
  );
  const after = simulateSeason({ ...base, teams: tradedTeams, sims: TRADE_SIMS, perSim: true });

  const find = (arr, id) => arr.find((f) => f.rosterId === id);
  const sideDelta = (team) => {
    const b = find(baseline, team.rosterId);
    const a = find(after, team.rosterId);
    // Current-week win % is borrowed straight from the season sim above — the same
    // run (and same seed) that produced the title/playoff numbers, so it's
    // internally consistent and free.
    return {
      rosterId: team.rosterId,
      teamName: team.teamName,
      isUser: team.isUser ?? false,
      before: { playoffProb: b.playoffProb, titleProb: b.titleProb, avgSeed: b.avgSeed, expWins: b.expWins, weekWinProb: b.weekWinProb },
      after: { playoffProb: a.playoffProb, titleProb: a.titleProb, avgSeed: a.avgSeed, expWins: a.expWins, weekWinProb: a.weekWinProb },
      delta: {
        playoffProb: Number((a.playoffProb - b.playoffProb).toFixed(1)),
        titleProb: Number((a.titleProb - b.titleProb).toFixed(1)),
        avgSeed: Number((a.avgSeed - b.avgSeed).toFixed(1)),
        expWins: Number((a.expWins - b.expWins).toFixed(1)),
        weekWinProb: weekWinProbDelta(a, b),
      },
      // 95% intervals: before, after, and the change (see tradeConfidence).
      ci: tradeConfidence(b.perSim, a.perSim),
    };
  };

  const nameOf = (id) => ({ playerId: id, name: catalog[id]?.name ?? String(id), bye: catalog[id]?.byeWeek ?? null });
  // Immediate drops take effect now (targetStart); deferred drops fire the week
  // an IR stash returns and reclaims his active slot. `week` is null for an
  // immediate drop; `whenReturns` names the returning player that forces a
  // deferred one, so the panel can say "drop X when Y comes back (wk N)".
  const dropList = (plan) => [
    ...plan.immediateDrops.map((id) => ({ ...nameOf(id), week: null, whenReturns: null })),
    ...plan.deferred.map((d) => ({
      ...nameOf(d.id), week: d.week, whenReturns: catalog[d.triggerId]?.name ?? null,
    })),
  ];
  return {
    available: true,
    maxRoster,
    dropsNeeded: { you: userPlan.totalDrops, partner: partnerPlan.totalDrops },
    drops: { you: dropList(userPlan), partner: dropList(partnerPlan) },
    // Rest-of-season projected points each side sends and receives (from the week the
    // trade takes effect through the last playoff week), with 95% ranges.
    value: {
      you: tradeValueLine(give, get, projectionMap, dropWeeks),
      partner: tradeValueLine(get, give, projectionMap, dropWeeks),
    },
    warnings,
    you: sideDelta(userTeam),
    partner: sideDelta(partnerTeam),
    // Every OTHER team's before/after/delta on the same five numbers. The two
    // season sims above already scored every team, so this is free -- a trade
    // between two teams shifts the whole league's title/playoff odds under CRN.
    // Sorted most-affected first (by |Δ championship %|); the client shows all.
    league: teams
      .filter((t) => t.rosterId !== userTeam.rosterId && t.rosterId !== partnerTeam.rosterId)
      .map((t) => sideDelta(t))
      .sort((x, y) => Math.abs(y.delta.titleProb) - Math.abs(x.delta.titleProb)),
  };
}

/**
 * Fair-counter on the sim: the trade is "fair" when both sides' championship-%
 * change is balanced (imbalance = yourΔc − theirΔc ≈ target, default 0). If one
 * side is winning, find the single throw-in from THAT side whose addition brings
 * the imbalance closest to the target — scored by the actual season sim, not by
 * points. Searches candidates at a cheap sim count, confirms the winner at full.
 */
export function suggestCounter(ctx, { partnerRosterId, give = [], get = [], userDrops = null, target = 0 }) {
  const active = ctx.projections ?? getActiveProjections();
  if (!active) return { available: false, reason: 'no_projections' };
  const { league, teams, week, catalog, scheduleWeeks, overlay } = ctx;
  const projectionMap = new Map(active.projections.map((p) => [p.playerId, p]));
  applyOverlay(projectionMap, overlay);
  pinLeagueActuals(projectionMap, ctx, week); // same pins as the analyzer

  const slotLabels = (league.rosterPositions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));
  const maxRoster = (league.rosterPositions ?? []).filter((p) => !['IR', 'TAXI'].includes(p)).length;
  const userTeam = teams.find((t) => t.isUser);
  const partnerTeam = teams.find((t) => t.rosterId === Number(partnerRosterId));
  if (!userTeam || !partnerTeam) return { available: false, reason: 'team_not_found' };

  const regularWeeks = league.regularSeasonWeeks ?? 14;
  const playoffWeekStart = league.playoffWeekStart ?? (regularWeeks + 1);
  const bracketSize = nextPow2(Math.max(1, Math.min(league.playoffTeams ?? 6, teams.length)));
  const rounds = Math.max(1, Math.round(Math.log2(bracketSize)));
  const dropWeeks = [];
  for (let w = week; w <= regularWeeks; w += 1) dropWeeks.push(w);
  for (let r = 0; r < rounds; r += 1) dropWeeks.push(playoffWeekStart + r);

  const inputsHash = computeInputsHash({ projectionVersion: active.version, teams, week, overlay: overlay ?? null });
  const seed = parseInt(computeSeedHash({ teams, week, overlay }).slice(0, 8), 16);
  const base = { league, teams, scheduleWeeks, week, projectionMap, catalog, slotLabels, seed, priorFinalMatchups: ctx.priorFinalMatchups, scoreCache: new Map() };
  const replacementFor = replacementLevels(teams, projectionMap, catalog);
  const optimalStarters = (playerIds) =>
    optimalAssign(playerIds, slotLabels, projectionMap, catalog, week).map((a) => a.playerId).filter(Boolean);

  // Evaluate a give/get trade at a sim count vs a matching baseline; return each
  // side's championship-% change (same seed => CRN cancels sim noise).
  const evalTrade = (giveList, getList, sims, baseline) => {
    const giveSet = new Set(giveList.map(String));
    const getSet = new Set(getList.map(String));
    const userAfter = [...userTeam.players.filter((id) => !giveSet.has(String(id))), ...getList];
    const partnerAfter = [...partnerTeam.players.filter((id) => !getSet.has(String(id))), ...giveList];
    const userNeed = Math.max(0, userAfter.length - maxRoster);
    const partnerNeed = Math.max(0, partnerAfter.length - maxRoster);
    const userDroppable = userTeam.players.filter((id) => !giveSet.has(String(id)));
    const partnerDroppable = partnerTeam.players.filter((id) => !getSet.has(String(id)));
    const uDrops = userDrops && userDrops.length >= userNeed
      ? userDrops.slice(0, userNeed)
      : chooseDrops(userAfter, userDroppable, userNeed, slotLabels, projectionMap, catalog, dropWeeks, replacementFor);
    const pDrops = chooseDrops(partnerAfter, partnerDroppable, partnerNeed, slotLabels, projectionMap, catalog, dropWeeks, replacementFor);
    const uSet = new Set(uDrops.map(String));
    const pSet = new Set(pDrops.map(String));
    const userFinal = userAfter.filter((id) => !uSet.has(String(id)));
    const partnerFinal = partnerAfter.filter((id) => !pSet.has(String(id)));
    // The swap goes live at targetStart (a player already done for the week holds the
    // deal to next week); weeks before it keep the pre-trade roster/starters, so mid-week
    // both sides are valued from the same week.
    const targetStart = tradeEffectiveWeek([...giveList, ...getList], projectionMap, week, catalog);
    const tradedTeams = teams.map((t) =>
      t.rosterId === userTeam.rosterId
        ? { ...t, players: userFinal, starters: optimalStarters(userFinal), playersBefore: t.players, startersBefore: t.starters, tradeEffectiveWeek: targetStart }
        : t.rosterId === partnerTeam.rosterId
          ? { ...t, players: partnerFinal, starters: optimalStarters(partnerFinal), playersBefore: t.players, startersBefore: t.starters, tradeEffectiveWeek: targetStart }
          : t);
    const after = simulateSeason({ ...base, teams: tradedTeams, sims });
    const bu = baseline.find((f) => f.rosterId === userTeam.rosterId);
    const bp = baseline.find((f) => f.rosterId === partnerTeam.rosterId);
    const au = after.find((f) => f.rosterId === userTeam.rosterId);
    const ap = after.find((f) => f.rosterId === partnerTeam.rosterId);
    return { youDelta: au.titleProb - bu.titleProb, partnerDelta: ap.titleProb - bp.titleProb };
  };

  const SEARCH_SIMS = 3000;
  const FAIR_TOL = 2;      // within ±2 championship pts of target = already fair

  const baseline = simulateSeason({ ...base, sims: SEARCH_SIMS, cacheWrite: true });
  const b0 = evalTrade(give, get, SEARCH_SIMS, baseline);
  const imbalance0 = b0.youDelta - b0.partnerDelta;
  if (Math.abs(imbalance0 - target) <= FAIR_TOL) {
    return { available: true, needed: false };
  }

  // Winning side adds a throw-in to hand the other side value back. Search the
  // ENTIRE remaining roster (every player not already in the deal) and pick the
  // one the sim says lands the imbalance closest to the target.
  const whoAdds = imbalance0 > target ? 'you' : 'them';
  const addTeam = whoAdds === 'you' ? userTeam : partnerTeam;
  const dealSet = new Set([...give.map(String), ...get.map(String)]);
  const cands = addTeam.players.filter((id) => !dealSet.has(String(id)));
  const withAdd = (id) => (whoAdds === 'you'
    ? { g: [...give, id], t: get }
    : { g: give, t: [...get, id] });

  let best = null;
  for (const id of cands) {
    const { g, t } = withAdd(id);
    const r = evalTrade(g, t, SEARCH_SIMS, baseline);
    const score = Math.abs((r.youDelta - r.partnerDelta) - target);
    if (!best || score < best.score) best = { id, score };
  }

  // Only suggest if a single add actually improves the balance.
  if (!best || best.score >= Math.abs(imbalance0 - target)) {
    return { available: true, needed: true, whoAdds, add: [] };
  }

  // Confirm the winner at TRADE_SIMS — the same count as the analyzer and the
  // finder — so the displayed before/after are apples-to-apples with every surface.
  const baseFull = simulateSeason({ ...base, sims: TRADE_SIMS });
  const beforeFull = evalTrade(give, get, TRADE_SIMS, baseFull);
  const { g, t } = withAdd(best.id);
  const confirm = evalTrade(g, t, TRADE_SIMS, baseFull);
  return {
    available: true,
    needed: true,
    whoAdds,
    add: [{ id: best.id, name: catalog[best.id]?.name ?? String(best.id) }],
    before: {
      youDelta: Number(beforeFull.youDelta.toFixed(1)),
      partnerDelta: Number(beforeFull.partnerDelta.toFixed(1)),
    },
    after: {
      youDelta: Number(confirm.youDelta.toFixed(1)),
      partnerDelta: Number(confirm.partnerDelta.toFixed(1)),
    },
  };
}

/**
 * Suggest the best trades across the league, scored by our season sim. Scours
 * plausible give/get combos with every opponent, cheaply pre-filters by starter
 * points, then runs the season sim on the most promising to return each side's
 * Δ championship %. The client applies the acceptance model (its per-manager
 * friendliness/relationship sliders) and ranks by expected gain = yourΔc × P(accept).
 */
// Trade acceptance — MUST stay in sync with src/utils/tradeAcceptance.ts (the
// Build-a-Trade analyzer uses that exact function). Probability the partner
// accepts, from THEIR title-odds gain and your read of them (friendliness /
// relationship, 0–10, neutral = 5). Keeping this identical is what makes the
// market ranking's accept % match the number you see in the analyzer.
const ACCEPT_BAR0 = 0.6, ACCEPT_K_FRIEND = 0.10, ACCEPT_K_REL = 0.05, ACCEPT_SPREAD = 1.5;
function acceptanceProbability(theirDeltaTitle, friendliness = 5, relationship = 5) {
  const threshold = ACCEPT_BAR0 - ACCEPT_K_FRIEND * (friendliness - 5) - ACCEPT_K_REL * (relationship - 5);
  const z = (theirDeltaTitle - threshold) / ACCEPT_SPREAD;
  return Math.max(3, Math.min(97, Math.round((1 / (1 + Math.exp(-z))) * 100)));
}

// ESPN starting-slot label -> lineupSlotId (mirror of the provider's SLOT_LABEL).
const ESPN_SLOT_ID = { QB: 0, RB: 2, WR: 4, TE: 6, DEF: 16, K: 17, FLEX: 23, WRRB_FLEX: 3, REC_FLEX: 5, SUPER_FLEX: 7 };
const ESPN_BENCH_SLOT = 20;
const ESPN_RESERVE_SLOTS = new Set([21, 24]); // IR + taxi: never auto-moved.

/**
 * Diff a team's CURRENT ESPN lineup against the optimal one and return the ESPN
 * LINEUP moves that reach it -- the exact items an ESPN ROSTER transaction needs.
 *   rosterSlots: [{ id (canonical), espnId, name, lineupSlotId }] (current state)
 *   optimalAssignments: [{ slot (label), playerId (canonical) }] from optimalAssign
 *   lockedIds: canonical ids whose NFL game has kicked off -> cannot be moved
 * Returns { moves, readable }: `moves` is the ESPN payload; `readable` drives the
 * confirmation UI. A player not in the optimal starters is benched (slot 20);
 * IR/taxi and locked players are left exactly where they are.
 */
export function computeLineupMoves(rosterSlots, optimalAssignments, lockedIds = new Set()) {
  const target = new Map(); // canonical id -> target lineupSlotId
  for (const a of optimalAssignments ?? []) {
    const slotId = ESPN_SLOT_ID[a.slot];
    if (slotId != null && a.playerId != null) target.set(String(a.playerId), slotId);
  }
  const moves = [];
  const readable = [];
  for (const rs of rosterSlots ?? []) {
    if (ESPN_RESERVE_SLOTS.has(rs.lineupSlotId)) continue; // leave IR/taxi alone
    const want = target.get(String(rs.id)) ?? ESPN_BENCH_SLOT; // not optimal -> bench
    if (want === rs.lineupSlotId) continue; // already in the right slot
    if (lockedIds.has(String(rs.id))) continue; // game started; ESPN would reject
    moves.push({ playerId: rs.espnId, type: 'LINEUP', fromLineupSlotId: rs.lineupSlotId, toLineupSlotId: want });
    readable.push({ name: rs.name, playerId: rs.espnId, from: rs.lineupSlotId, to: want, benched: want === ESPN_BENCH_SLOT });
  }
  return { moves, readable };
}

/**
 * `sender` (the automated trade sender; absent for the UI finder) narrows the SAME
 * per-manager search to the user's standing rules instead of pinned targets:
 *   giveAllow     ids I'm willing to give (empty = any of mine)
 *   getAllow      ids I'm willing to receive (empty = any of theirs)
 *   protect       ids I never give
 *   givePositions / getPositions   positions allowed on each side (empty = any)
 *   minYouDelta   keep a trade only if MY title % rises at least this much (pts)
 *   maxPartnerLoss  ...and the partner's title % falls at most this much (pts)
 *   reservedSlots roster spots ESPN is holding for the user's pending offers
 * Uneven packages are allowed: when the user would overflow, the sim drops his
 * rest-of-season worst active, unprotected player (returned in `drops.you`, and
 * sent with the offer); a partner overflow is his to settle on accepting.
 * With `sender`, the per-manager "keep the best one anyway" fallback is off: a
 * manager with nothing clearing the thresholds contributes nothing.
 *
 * `givePosition` and `shape` are candidate filters for the UI finder's ticket,
 * the same kind as `position`: they narrow which combos get simmed and change
 * nothing about how a combo is valued. `givePosition` keeps only trades that
 * send at least one of the user's players at that position; `shape` is
 * `{ give, get }` package sizes and keeps only that one shape. `shapes` is the
 * same filter for SEVERAL sizes at once (`[{ give, get }, ...]`, empty = every
 * size); it wins over `shape` when both are given.
 */
export async function suggestTrades(ctx, { maxSim = 15, partnerRosterId = null, position = null, givePosition = null, shape = null, shapes = null, givePlayerIds = [], getPlayerIds = [], readsByRoster = {}, sender = null } = {}) {
  const active = ctx.projections ?? getActiveProjections();
  if (!active) return { available: false, reason: 'no_projections' };
  const { league, teams, week, catalog, scheduleWeeks, overlay } = ctx;
  const projectionMap = new Map(active.projections.map((p) => [p.playerId, p]));
  applyOverlay(projectionMap, overlay);
  // Same as analyzeTrade (and the hub): finished games resolve on their real
  // score, so a deal found here prices exactly as it does in the analyzer.
  pinLeagueActuals(projectionMap, ctx, week);

  const slotLabels = (league.rosterPositions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));
  const maxRoster = (league.rosterPositions ?? []).filter((p) => !['IR', 'TAXI'].includes(p)).length;
  const userTeam = teams.find((t) => t.isUser);
  if (!userTeam) return { available: false, reason: 'team_not_found' };

  // Optional must-include targets on BOTH sides at once: `getMust` = opponent
  // players every trade must acquire, `giveMust` = your players every trade must
  // send. Multiple per side. Each is a hard candidate constraint, so the finder
  // only sims trades that contain the exact core you pinned (plus balancing
  // throw-ins). getMust come from ONE opponent's roster (the chosen manager), so
  // they pin the search to his team.
  // The Trades-tab finder passes its picked players as sender.giveMust / getMust
  // (user 2026-10-06: a picked player must be IN the deal, not the whole deal).
  const giveMust = [...new Set([...(givePlayerIds ?? []), ...(sender?.giveMust ?? [])].map(String))];
  const getMust = [...new Set([...(getPlayerIds ?? []), ...(sender?.getMust ?? [])].map(String))];
  const getOwner = getMust.length
    ? teams.find((t) => !t.isUser && getMust.every((id) => t.players.map(String).includes(id))) ?? null
    : null;
  const scopedPartnerId = getOwner != null ? getOwner.rosterId : partnerRosterId;
  const hasTarget = giveMust.length > 0 || getMust.length > 0;

  // Manager-first: when a partner is chosen (or implied by a get-target), search
  // ONLY that manager (a wider, deeper net). Otherwise every opponent.
  const opponents = scopedPartnerId != null
    ? teams.filter((t) => !t.isUser && t.rosterId === scopedPartnerId)
    : teams.filter((t) => !t.isUser);
  if (opponents.length === 0) return { available: true, suggestions: [], debug: { generated: 0, simmed: 0, positive: 0, ms: 0 } };

  const regularWeeks = league.regularSeasonWeeks ?? 14;
  const playoffWeekStart = league.playoffWeekStart ?? (regularWeeks + 1);
  const bracketSize = nextPow2(Math.max(1, Math.min(league.playoffTeams ?? 6, teams.length)));
  const rounds = Math.max(1, Math.round(Math.log2(bracketSize)));
  const lastWeek = playoffWeekStart + rounds - 1;
  const dropWeeksFrom = (start) => {
    const out = [];
    for (let w = start; w <= regularWeeks; w += 1) out.push(w);
    for (let r = 0; r < rounds; r += 1) out.push(playoffWeekStart + r);
    return out;
  };

  const inputsHash = computeInputsHash({ projectionVersion: active.version, teams, week, overlay: overlay ?? null });
  const seed = parseInt(computeSeedHash({ teams, week, overlay }).slice(0, 8), 16);
  const base = { league, teams, scheduleWeeks, week, projectionMap, catalog, slotLabels, seed, priorFinalMatchups: ctx.priorFinalMatchups, scoreCache: new Map() };
  const replacementFor = replacementLevels(teams, projectionMap, catalog);

  // Best current-week lineup a roster can field — so the after-trade current week
  // reflects the deal (same fix as the analyzer). Without it the this-week win% is 0.
  const optimalStarters = (playerIds) =>
    optimalAssign(playerIds, slotLabels, projectionMap, catalog, week).map((a) => a.playerId).filter(Boolean);

  // Season-sim a give/get trade with a specific partner vs a shared baseline.
  const evalTrade = (giveList, getList, partnerTeam, sims, baseline) => {
    const giveSet = new Set(giveList.map(String));
    const getSet = new Set(getList.map(String));
    const userAfter = [...userTeam.players.filter((id) => !giveSet.has(String(id))), ...getList];
    const partnerAfter = [...partnerTeam.players.filter((id) => !getSet.has(String(id))), ...giveList];
    // The swap goes live at targetStart (a player already done for the week holds the
    // deal to next week); weeks before it keep the pre-trade roster/starters, so mid-week
    // both sides are valued from the same week.
    const targetStart = tradeEffectiveWeek([...giveList, ...getList], projectionMap, week, catalog);
    const dropWeeks = dropWeeksFrom(targetStart);
    // Roster-limit drops: the analyzer's IR-aware plan, verbatim. A player stashed
    // in a real IR slot frees an active spot while he's out, so an uneven trade can
    // need no drop now; the drop is deferred to his return week (dropSchedule).
    // Only difference: the sender never drops a player the user protected.
    const userDroppable = userTeam.players.filter((id) => !giveSet.has(String(id))
      && !(sender && senderProtect.has(String(id))));
    const partnerDroppable = partnerTeam.players.filter((id) => !getSet.has(String(id)));
    const planFor = (team, afterPlayers, droppableIds, limit = maxRoster) => planIrAwareDrops({
      team, afterPlayers, droppableIds, maxRoster: limit, targetStart, lastWeek,
      slotLabels, projectionMap, catalog, dropWeeks, replacementFor,
    });
    // ESPN holds an open spot for each of the user's pending net-add offers, so
    // the sender plans drops against that smaller limit (the analyzer, which
    // knows no pending offers, uses the plain limit).
    const userPlan = planFor(userTeam, userAfter, userDroppable, maxRoster - Math.max(0, Number(sender?.reservedSlots) || 0));
    const partnerPlan = planFor(partnerTeam, partnerAfter, partnerDroppable);
    const tradeSwap = (t, plan) => ({
      ...t,
      players: plan.finalPlayers,
      starters: optimalStarters(plan.finalPlayers),
      playersBefore: t.players,
      startersBefore: t.starters,
      tradeEffectiveWeek: targetStart,
      dropSchedule: Object.keys(plan.dropSchedule).length ? plan.dropSchedule : null,
    });
    const tradedTeams = teams.map((t) =>
      t.rosterId === userTeam.rosterId
        ? tradeSwap(t, userPlan)
        : t.rosterId === partnerTeam.rosterId
          ? tradeSwap(t, partnerPlan)
          : t);
    const after = simulateSeason({ ...base, teams: tradedTeams, sims, perSim: Boolean(baseline[0]?.perSim) });
    const bu = baseline.find((f) => f.rosterId === userTeam.rosterId);
    const bp = baseline.find((f) => f.rosterId === partnerTeam.rosterId);
    const au = after.find((f) => f.rosterId === userTeam.rosterId);
    const ap = after.find((f) => f.rosterId === partnerTeam.rosterId);
    // How much the trade upgrades the PARTNER's starters (pts/week) — the main
    // driver of whether they'd accept.
    const theirValueDelta = computeStarterImpact(partnerTeam.players, partnerAfter, slotLabels, projectionMap, catalog).delta;
    // Playoff-odds delta rides the SAME seeded season sim as the title delta — no
    // extra run, no added noise.
    // Playoff-odds AND current-week win% deltas both ride the SAME seeded season
    // sim as the title delta — no extra runs, no added noise.
    return {
      youDelta: au.titleProb - bu.titleProb,
      partnerDelta: ap.titleProb - bp.titleProb,
      youPlayoffDelta: au.playoffProb - bu.playoffProb,
      partnerPlayoffDelta: ap.playoffProb - bp.playoffProb,
      youWeekDelta: weekWinProbDelta(au, bu),
      partnerWeekDelta: weekWinProbDelta(ap, bp),
      theirValueDelta,
      userDrops: userPlan.immediateDrops,
      partnerDrops: partnerPlan.immediateDrops,
      userDeferred: userPlan.deferred,
      // Not enough droppable bodies to make room now (every candidate protected).
      userDropShort: userPlan.immediateDrops.length < userPlan.immediateNeed,
      // 95% half-widths on the two title changes (full-count runs only).
      youTitleCi: tradeConfidence(bu.perSim, au.perSim)?.delta.titleProb ?? null,
      partnerTitleCi: tradeConfidence(bp.perSim, ap.perSim)?.delta.titleProb ?? null,
    };
  };

  // Yield to the event loop so a concurrent request (e.g. the trade analyzer)
  // isn't starved while the search runs.
  const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

  // ── Candidate generation is CHEAP: fair-value combos with each opponent
  // (1-1, 2-1, 1-2, 2-2, 3-3), scored by a starter-points PROXY (no simming).
  // Only the competent few get the expensive season sim — that's what keeps this
  // fast instead of simming thousands of trades.
  const TRADEABLE = ['QB', 'RB', 'WR', 'TE'];
  const projected = (id) => projectionMap.get(id)?.mean ?? 0;
  const val = (ids) => ids.reduce((s, id) => s + projected(id), 0);
  // Trade VALUE (VOR × position weight vs a 12-team reference) + a NEUTRAL
  // acceptance estimate — the same currency the trade detail uses, so the Market
  // ranking (title gain × accept %) lines up with the deal you open. Per-manager
  // scouting dials refine the % further on the detail view.
  const startersPerTeam = (pos) => {
    const ded = slotLabels.filter((s) => s === pos).length;
    const flex = slotLabels.filter((s) => FLEX_ELIGIBILITY[s]?.includes(pos)).length;
    return ded + flex / 3;
  };
  const TRADE_POS_W = { QB: 1.4, RB: 0.85, WR: 1.25, TE: 1.1, DEF: 0.25, K: 0.2 };
  const replByPos = {};
  const replacementTotal = (pos) => {
    if (replByPos[pos] === undefined) {
      const totals = active.projections.filter((p) => p.position === pos).map((p) => p.seasonTotal ?? 0).sort((a, b) => b - a);
      const rank = Math.max(0, Math.round(12 * Math.max(1, startersPerTeam(pos))) - 1);
      replByPos[pos] = totals[Math.min(totals.length - 1, rank)] ?? 0;
    }
    return replByPos[pos];
  };
  const valueOf = (id) => {
    const p = projectionMap.get(id);
    if (!p) return 0;
    return ((p.seasonTotal ?? 0) - replacementTotal(p.position)) * (TRADE_POS_W[p.position] ?? 1);
  };
  const sumValue = (ids) => ids.reduce((s, id) => s + Math.max(0, valueOf(id)), 0);
  const valueGapOf = (give, get) => sumValue(give) - sumValue(get); // >0 = you overpay
  const acceptEstimate = (theirValueDelta, valueGap) => {
    let s = 0.35;
    s += theirValueDelta * (theirValueDelta >= 0 ? 1.15 : 1.35);
    s += Math.max(-3.5, Math.min(3.5, valueGap / 18));
    return Math.max(3, Math.min(97, Math.round(100 / (1 + Math.exp(-s / 3.2)))));
  };
  // Sender rules filter each side's pool BEFORE the top-9 cut, so an allowed
  // deeper player can still be offered.
  const senderGiveAllow = new Set((sender?.giveAllow ?? []).map(String));
  const senderGetAllow = new Set((sender?.getAllow ?? []).map(String));
  const senderProtect = new Set((sender?.protect ?? []).map(String));
  const senderGivePos = sender?.givePositions?.length ? sender.givePositions : null;
  const senderGetPos = sender?.getPositions?.length ? sender.getPositions : null;
  const senderAllows = (team, id) => {
    if (!sender) return true;
    const pos = catalog[id]?.position;
    if (team.isUser) {
      if (senderProtect.has(String(id))) return false;
      // A pinned player is always allowed; the positions bind everyone else.
      if (giveMust.includes(String(id))) return true;
      if (senderGiveAllow.size && !senderGiveAllow.has(String(id))) return false;
      return !senderGivePos || senderGivePos.includes(pos);
    }
    if (getMust.includes(String(id))) return true;
    if (senderGetAllow.size && !senderGetAllow.has(String(id))) return false;
    return !senderGetPos || senderGetPos.includes(pos);
  };
  const tradeable = (team) => {
    const pool = team.players
      .filter((id) => TRADEABLE.includes(catalog[id]?.position) && senderAllows(team, id))
      .sort((a, b) => projected(b) - projected(a));
    const top = pool.slice(0, 9);
    // A pinned (must-include) player is always in the pool, even below the top 9.
    const must = team.isUser ? giveMust : getMust;
    for (const id of pool) if (must.includes(String(id)) && !top.includes(id)) top.push(id);
    return top;
  };
  const combos = (arr, k) => {
    if (k <= 0) return [[]];
    if (k > arr.length) return [];
    const out = [];
    for (let i = 0; i <= arr.length - k; i += 1) {
      for (const rest of combos(arr.slice(i + 1), k - 1)) out.push([arr[i], ...rest]);
    }
    return out;
  };
  const nameOf = (id) => catalog[id]?.name ?? String(id);
  // Drops as the UI/ESPN need them: `you` = cut now (goes into the ESPN offer),
  // `youLater` = cut the week an IR stash returns (the analyzer's deferred drop),
  // `partner` = what we expect them to cut now (their call).
  const dropsView = (ev) => ({
    you: ev.userDrops.map((id) => ({ id, name: nameOf(id), bye: catalog[id]?.byeWeek ?? null })),
    youLater: (ev.userDeferred ?? []).map((d) => ({ id: d.id, name: nameOf(d.id), bye: catalog[d.id]?.byeWeek ?? null, week: d.week, whenReturns: nameOf(d.triggerId) })),
    partner: ev.partnerDrops.map((id) => ({ id, name: nameOf(id), bye: catalog[id]?.byeWeek ?? null })),
  });
  // Every practical shape, including uneven ones (3-for-2, 3-for-1, etc.) so a lopsided
  // roster still produces balanced combos. Candidate generation is cheap (no sims); the
  // gap-sort + fairness ranking still pick the best few to actually simulate.
  // No 3-for-1 / 1-for-3 (user 2026-10-06): packages that lopsided in player count are
  // consolidation trades the sim misprices (it gives depth almost no value).
  const SIZES = [[1, 1], [2, 1], [1, 2], [2, 2], [3, 3], [3, 2], [2, 3]];
  const wantedShapes = (Array.isArray(shapes) && shapes.length ? shapes : shape ? [shape] : [])
    .map((sh) => [Number(sh?.give), Number(sh?.get)])
    .filter(([k, j]) => k >= 1 && j >= 1);
  const sizes = wantedShapes.length
    ? SIZES.filter(([k, j]) => wantedShapes.some(([wk, wj]) => wk === k && wj === j))
    : SIZES;
  const giveTargetPos = givePosition && ['QB', 'RB', 'WR', 'TE'].includes(givePosition) ? givePosition : null;
  // "I give up at most N projected points" (net, rest of season): a hard limit applied
  // BEFORE any sim, so it also makes the search cheaper.
  const maxNetLoss = Number.isFinite(Number(sender?.maxNetPointsLoss)) && sender?.maxNetPointsLoss != null
    ? Math.max(0, Number(sender.maxNetPointsLoss)) : null;
  const valueWeeks = dropWeeksFrom(week);
  const rosOf = new Map();
  const rosSum = (ids) => ids.reduce((acc, id) => {
    if (!rosOf.has(id)) rosOf.set(id, rosPointsLine([id], projectionMap, valueWeeks).points);
    return acc + rosOf.get(id);
  }, 0);

  const t0 = Date.now();
  // Optional "upgrade this position" filter: only keep trades that raise the
  // user's STARTING output at that position (its dedicated + flex starters). It's
  // a candidate filter — championship % is still the value; this just narrows the
  // search to trades that improve, say, RB.
  const targetPos = position && ['QB', 'RB', 'WR', 'TE'].includes(position) ? position : null;
  const beforePos = targetPos ? positionStarterMean(userTeam.players, targetPos, slotLabels, projectionMap, catalog) : 0;

  // Candidate generation uses ONLY projected-value fairness to decide which trades
  // are worth simulating — NO starter-lineup metric. Championship % from the sim
  // is the only thing that determines value; this just picks the near-even trades
  // to sim (we can't sim every possible combo). gap = how balanced the trade is;
  // edge = how much MORE projected value YOU get (positive = leans your way).
  const scored = [];
  for (const opp of opponents) {
    const mine = tradeable(userTeam);
    const theirs = tradeable(opp);
    for (const [k, j] of sizes) {
      for (const give of combos(mine, k)) {
        if (giveTargetPos && !give.some((id) => catalog[id]?.position === giveTargetPos)) continue;
        const gv = val(give);
        for (const get of combos(theirs, j)) {
          const tv = val(get);
          const r = tv > 0 ? gv / tv : 1;
          // Value band only prunes the ALL-managers pool (best deals) so it doesn't try
          // to build 100k combos. A CLICKED manager keeps EVERY combo — the gap-sort
          // below still sims the most balanced first, so you always get that manager's
          // 5 fairest trades, never blank.
          if (scopedPartnerId == null && (r < 0.5 || r > 2.0)) continue;
          // Must-include targets: the trade must contain every pinned player on
          // its side (multiple allowed on each side).
          if (giveMust.length && !giveMust.every((id) => give.map(String).includes(id))) continue;
          if (maxNetLoss != null && rosSum(get) - rosSum(give) < -maxNetLoss) continue;
          if (getMust.length && !getMust.every((id) => get.map(String).includes(id))) continue;
          if (targetPos) {
            const userAfter = userTeam.players.filter((id) => !give.includes(id)).concat(get);
            const afterPos = positionStarterMean(userAfter, targetPos, slotLabels, projectionMap, catalog);
            if (afterPos <= beforePos + 0.1) continue; // must upgrade that position's starters
          }
          scored.push({ partner: opp, give, get, gap: Math.abs(gv - tv), edge: tv - gv, ratio: r, size: `${k}-${j}` });
        }
      }
    }
  }

  // ── Pick each manager's most VALUE-BALANCED candidates WITHOUT simulating. gap =
  // |give value − get value|, so the smallest gaps are the fairest, most realistic
  // swaps. ONLY these get the (expensive) season sim below. This is the whole fix:
  // the old design SCANNED hundreds of trades with full sims and timed out after ~20,
  // leaving most managers empty. Now we sim ~K per manager and always cover everyone.
  const dedupeKey = (c) => `${c.partner.rosterId}|${[...c.give].sort()}|${[...c.get].sort()}`;
  // A specific-player target is a tiny search -> keep more finalists; a pinned
  // manager 8; the all-managers sweep 5.
  const K_PER_MGR = hasTarget && scopedPartnerId != null ? 14 : scopedPartnerId != null ? 8 : 5;
  const byMgr = new Map();
  const seen = new Set();
  for (const c of scored) {
    const key = dedupeKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    const list = byMgr.get(c.partner.rosterId) ?? [];
    list.push(c);
    byMgr.set(c.partner.rosterId, list);
  }
  // Each manager contributes its K fairest-by-value trades, interleaved round-robin so
  // a time cut-off still leaves every manager represented rather than starving the tail.
  /* A PINNED manager (the Trades-tab finder and the trade sender) is searched SHAPE BY
     SHAPE. It used to take that manager's K most value-balanced packages across every
     shape at once, which broke in two ways:
       - with many shapes allowed, thousands of 3-for-3 / 3-for-2 combos sum to nearly
         the same projected points, so they took every slot and the 1-for-1s and
         2-for-1s were never looked at -- "Any" found FEWER deals than picking shapes;
       - an equal-points swap is, almost by construction, a trade that barely helps
         anyone, so most of the slots were spent on packages that could not win.
     Now every allowed shape gets its own quota. Half of each quota goes to the packages
     that lift BOTH teams' starting lineups the most (ranked by the smaller of the two
     lifts: a real trade is one where each side gets better where it is thin), the other
     half to the most balanced on VALUE OVER REPLACEMENT. Two things were tried and are
     wrong, both because they pick robberies (three bench bodies for his best receiver):
     ranking by MY lift alone, and "balanced" meaning raw projected points summed, under
     which three 6-point bench players equal one 18-point star. Still no sim here:
     this only decides what is worth simming. The season sim alone decides what a trade
     is worth. */
  const perShape = scopedPartnerId != null && !hasTarget;
  let finalists = [];
  if (perShape) {
    const list = [...byMgr.values()][0] ?? [];
    const byShape = new Map();
    for (const c of list) {
      const l = byShape.get(c.size) ?? [];
      l.push(c);
      byShape.set(c.size, l);
    }
    // The Trades-tab finder asks for ONE shape per request, so a shape's candidates never
    // depend on which other shapes were picked (adding a shape can only add deals). The
    // background sender asks for every shape at once and splits one budget between them.
    const LIGHT_BUDGET = 60;
    const quota = sizes.length === 1
      ? 24
      : Math.max(6, Math.min(20, Math.floor(LIGHT_BUDGET / Math.max(1, byShape.size))));
    const lineupMean = (ids) => bestLineupDistribution(ids, slotLabels, projectionMap, catalog, null).mean;
    const partnerTeam = list[0]?.partner ?? null;
    const myLineupBefore = lineupMean(userTeam.players);
    const theirLineupBefore = partnerTeam ? lineupMean(partnerTeam.players) : 0;
    // The smaller of the two starting-lineup lifts (points per week): positive only when
    // the package makes BOTH lineups better.
    const mutualLift = (c) => {
      const mine = userTeam.players.filter((id) => !c.give.includes(id)).concat(c.get);
      const theirs = c.partner.players.filter((id) => !c.get.includes(id)).concat(c.give);
      return Math.min(lineupMean(mine) - myLineupBefore, lineupMean(theirs) - theirLineupBefore);
    };
    const picked = [];
    for (const shapeList of byShape.values()) {
      // Balance is RELATIVE to what changes hands, and a package that moves no real
      // value is skipped: otherwise bench-for-bench swaps (zero value each way, so a
      // "perfect" balance) take every slot.
      const fair = shapeList
        .map((c) => {
          const total = sumValue(c.give) + sumValue(c.get);
          return { c, total, rel: Math.abs(valueGapOf(c.give, c.get)) / Math.max(1, total) };
        })
        .filter((x) => x.total > 0)
        .sort((x, y) => x.rel - y.rel || y.total - x.total || x.c.gap - y.c.gap)
        .map((x) => x.c);
      const half = Math.ceil(quota / 2);
      const chosen = fair.slice(0, half);
      const taken = new Set(chosen.map(dedupeKey));
      // Mutual lift, over the 600 most balanced packages of this shape.
      const lifted = fair
        .filter((c) => !taken.has(dedupeKey(c)))
        .slice(0, 600)
        .map((c) => ({ c, lift: mutualLift(c) }))
        .filter((x) => x.lift > 0)
        .sort((x, y) => y.lift - x.lift || x.c.gap - y.c.gap);
      for (const { c } of lifted) {
        if (chosen.length >= quota) break;
        chosen.push(c);
      }
      // A thin shape (few lift candidates) tops up with the next most balanced.
      for (const c of fair) {
        if (chosen.length >= quota) break;
        if (!chosen.includes(c)) chosen.push(c);
      }
      picked.push(chosen);
    }
    // Round-robin across shapes so a time cut-off still leaves every shape represented.
    const longest = Math.max(0, ...picked.map((l) => l.length));
    for (let i = 0; i < longest; i += 1) {
      for (const l of picked) if (l[i]) finalists.push(l[i]);
    }
  } else {
    const perMgr = [...byMgr.values()].map((list) =>
      [...list].sort((a, b) => a.gap - b.gap).slice(0, K_PER_MGR));
    for (let i = 0; i < K_PER_MGR; i += 1) {
      for (const list of perMgr) if (list[i]) finalists.push(list[i]);
    }
  }

  // ── Sim ONLY the finalists, at a light count — fast enough to cover every manager
  // inside the budget. CRN + a stable seed keep each delta consistent across refreshes;
  // the finder is a directional read (open a deal in the analyzer for the exact number).
  // A single clicked manager is only ~K trades, so sim it at the FULL analyzer count —
  // its numbers then MATCH the Build-a-Trade analyzer exactly. The all-managers sweep
  // stays a light, fast scan (hence approximate, clearly a quick read).
  /* Per-shape search = more candidates than can be simmed at the analyzer's count inside
     one request, so it is screened first: every finalist gets a light 600-sim read (same
     seed, CRN), and only the ones that look like they raise MY title odds go on to the
     full analyzer count below. What is finally shown is always the full-count number. */
  if (perShape && finalists.length) {
    const LIGHT_SIMS = 600;
    const FULL_CAP = sizes.length === 1 ? 8 : 12;
    const lightBaseline = simulateSeason({ ...base, sims: LIGHT_SIMS, cacheWrite: true });
    const screened = [];
    let n = 0;
    for (const c of finalists) {
      if (Date.now() - t0 > 11_000) break;
      let ev;
      try { ev = evalTrade(c.give, c.get, c.partner, LIGHT_SIMS, lightBaseline); } catch { continue; }
      n += 1;
      if (n % 6 === 0) await yieldToLoop();
      if (sender && ev.userDropShort) continue;
      screened.push({ c, you: ev.youDelta, partner: ev.partnerDelta });
    }
    // Which ones earn the full-count sim. NOT simply "my biggest gain": that fills every
    // slot with robberies nobody would accept. A package is scored by my gain, capped by
    // what the partner keeps (his change plus the loss I would ask him to swallow), so a
    // deal that helps me AND leaves him whole outranks one that guts him. 600 sims is a
    // noisy read of a small edge, so a package just under zero still gets its look; the
    // real cut (my title odds must RISE) is applied on the full-count number.
    const tolerance = Number.isFinite(Number(sender?.maxPartnerLoss)) ? Number(sender.maxPartnerLoss) : 3;
    const mutual = (x) => Math.min(x.you, x.partner + tolerance);
    finalists = screened
      .filter((x) => x.you > -0.5)
      .sort((x, y) => mutual(y) - mutual(x) || y.you - x.you)
      .slice(0, FULL_CAP)
      .map((x) => x.c);
  }
  const FINDER_SIMS = scopedPartnerId != null ? TRADE_SIMS : 600;
  const finalBaseline = simulateSeason({ ...base, sims: FINDER_SIMS, cacheWrite: true, perSim: FINDER_SIMS === TRADE_SIMS });
  const suggestions = [];
  let re = 0;
  let finalErrors = 0;
  for (const c of finalists) {
    if (Date.now() - t0 > 22_000) break;   // return what we have well before the client's 30s abort
    let ev;
    try { ev = evalTrade(c.give, c.get, c.partner, FINDER_SIMS, finalBaseline); }
    catch { finalErrors += 1; continue; }
    if (sender && ev.userDropShort) continue; // can't make room without cutting a protected/IR player
    const { youDelta, partnerDelta, youPlayoffDelta, partnerPlayoffDelta, youWeekDelta, partnerWeekDelta } = ev;
    re += 1;
    if (re % 3 === 0) await yieldToLoop();
    // No title constraint — keep every trade, ranked by fairness below.
    const read = readsByRoster[c.partner.rosterId] ?? {};
    const accept = acceptanceProbability(partnerDelta, read.friendliness ?? 5, read.relationship ?? 5);
    suggestions.push({
      partnerRosterId: c.partner.rosterId,
      partnerName: c.partner.teamName,
      give: c.give.map((id) => ({ id, name: nameOf(id), bye: catalog[id]?.byeWeek ?? null })),
      get: c.get.map((id) => ({ id, name: nameOf(id), bye: catalog[id]?.byeWeek ?? null })),
      youDelta: Number(youDelta.toFixed(1)),
      partnerDelta: Number(partnerDelta.toFixed(1)),
      youPlayoffDelta: Number(youPlayoffDelta.toFixed(1)),
      partnerPlayoffDelta: Number(partnerPlayoffDelta.toFixed(1)),
      youWeekDelta: youWeekDelta ?? null,
      partnerWeekDelta: partnerWeekDelta ?? null,
      acceptance: accept,
      score: Number((youDelta * (accept / 100)).toFixed(2)),
      youTitleCi: ev.youTitleCi,
      partnerTitleCi: ev.partnerTitleCi,
      // Rest-of-season projected points sent / received / net, with 95% ranges.
      value: tradeValueLine(c.give, c.get, projectionMap, valueWeeks),
      // Who each side cuts to fit an uneven package (rest-of-season worst player).
      // Yours go into the ESPN offer; theirs is only what we expect them to drop.
      drops: dropsView(ev),
    });
  }
  // ── ALL-MANAGERS SWEEP consistency: the deltas above are a light 600-sim ESTIMATE, which
  // does not match the Build-a-Trade analyzer (TRADE_SIMS). Re-sim the deals we will actually
  // surface at the FULL analyzer count so every number shown MATCHES the analyzer exactly
  // (identical sims + CRN seed => identical result). Bounded to a few per manager, ranked by
  // the light estimate, round-robin so coverage holds, and time-guarded so it never times out.
  // Only re-simmed deals are kept, so nothing displayed is an approximation. (A single clicked
  // manager already ran at TRADE_SIMS above, so it is skipped here.)
  if (partnerRosterId == null && suggestions.length) {
    const REFINE_PER_MGR = 3;
    const bySugMgr = new Map();
    for (const s of suggestions) {
      const l = bySugMgr.get(s.partnerRosterId) ?? [];
      l.push(s);
      bySugMgr.set(s.partnerRosterId, l);
    }
    const perMgrTop = [...bySugMgr.values()].map((l) =>
      [...l].sort((a, b) => b.youDelta - a.youDelta).slice(0, REFINE_PER_MGR));
    const refineOrder = [];
    for (let i = 0; i < REFINE_PER_MGR; i += 1) {
      for (const l of perMgrTop) if (l[i]) refineOrder.push(l[i]);
    }
    const fullBaseline = simulateSeason({ ...base, sims: TRADE_SIMS, cacheWrite: true, perSim: true });
    const refined = [];
    for (const s of refineOrder) {
      if (Date.now() - t0 > 25_000) break;   // client aborts at 30s — return the exact ones we have
      const partnerTeam = teams.find((t) => t.rosterId === s.partnerRosterId);
      let ev;
      try { ev = evalTrade(s.give.map((g) => g.id), s.get.map((g) => g.id), partnerTeam, TRADE_SIMS, fullBaseline); }
      catch { continue; }
      s.youDelta = Number(ev.youDelta.toFixed(1));
      s.partnerDelta = Number(ev.partnerDelta.toFixed(1));
      s.youPlayoffDelta = Number(ev.youPlayoffDelta.toFixed(1));
      s.partnerPlayoffDelta = Number(ev.partnerPlayoffDelta.toFixed(1));
      s.youWeekDelta = ev.youWeekDelta ?? s.youWeekDelta;
      s.partnerWeekDelta = ev.partnerWeekDelta ?? s.partnerWeekDelta;
      s.youTitleCi = ev.youTitleCi;
      s.partnerTitleCi = ev.partnerTitleCi;
      s.drops = dropsView(ev);
      const read = readsByRoster[s.partnerRosterId] ?? {};
      s.acceptance = acceptanceProbability(s.partnerDelta, read.friendliness ?? 5, read.relationship ?? 5);
      s.score = Number((s.youDelta * (s.acceptance / 100)).toFixed(2));
      refined.push(s);
      if (refined.length % 3 === 0) await yieldToLoop();
    }
    suggestions.length = 0;
    suggestions.push(...refined);
  }
  // Keep only trades that RAISE the user's title (youDelta > 0) — a deal that lowers
  // your own championship odds is not a real suggestion. Safety net: if a manager has
  // NO positive trade at all, keep its single best (highest youDelta) so it never goes
  // blank. Ordered by your title gain, biggest first — the deals worth proposing.
  const byMgrSug = new Map();
  for (const s of suggestions) {
    const list = byMgrSug.get(s.partnerRosterId) ?? [];
    list.push(s);
    byMgrSug.set(s.partnerRosterId, list);
  }
  const kept = [];
  if (sender) {
    // Sender thresholds replace the positive-or-fallback rule: only deals that
    // clear BOTH the user's minimum gain and the partner's maximum loss.
    const minYou = Number(sender.minYouDelta ?? 0);
    const maxLoss = Number(sender.maxPartnerLoss ?? Infinity);
    kept.push(...suggestions.filter((s) => s.youDelta > 0 && s.youDelta >= minYou && s.partnerDelta >= -maxLoss));
  } else for (const list of byMgrSug.values()) {
    const positive = list.filter((s) => s.youDelta > 0);
    if (positive.length) kept.push(...positive);
    else kept.push([...list].sort((a, b) => b.youDelta - a.youDelta)[0]);
  }
  kept.sort((a, b) => b.youDelta - a.youDelta);

  return {
    available: true,
    suggestions: kept.slice(0, 60),
    debug: {
      opponents: opponents.length,
      generated: scored.length,      // candidate combos built (no sim)
      finalists: finalists.length,   // fairest-by-value picked to actually sim
      simmed: re,                    // finalists that finished simulating
      positive: suggestions.filter((s) => s.youDelta > 0).length,
      suggestions: kept.length,      // shown (positive, or a per-manager fallback)
      finalErrors,                   // candidates that threw while simming
      ms: Date.now() - t0,
    },
  };
}

/**
 * Best legal starting lineup from a pool of players: greedily fill each
 * starting slot with the highest-projection eligible player left. Used to
 * value a roster before and after a trade — a trade is only worth what it
 * does to the lineup you'd actually start, not your bench.
 */
function bestLineupDistribution(playerIds, slotLabels, projectionMap, catalog, week) {
  const pool = playerIds
    .map((id) => ({
      id,
      position: catalog[id]?.position,
      dist: playerDistribution(id, projectionMap, catalog[id], week),
    }))
    .filter((p) => p.position);

  const used = new Set();
  let mean = 0;
  let variance = 0;
  const starters = [];

  for (const slot of slotLabels) {
    let best = null;
    for (const p of pool) {
      if (used.has(p.id)) continue;
      if (!slotAllows(slot, p.position)) continue;
      if (!best || p.dist.mean > best.dist.mean) best = p;
    }
    if (best) {
      used.add(best.id);
      mean += best.dist.mean;
      variance += best.dist.stdev * best.dist.stdev;
      starters.push(best.id);
    }
  }

  return { mean, sigma: Math.sqrt(variance), starters };
}

function computeStarterImpact(playerIdsBefore, playerIdsAfter, slotLabels, projectionMap, catalog) {
  const before = bestLineupDistribution(playerIdsBefore, slotLabels, projectionMap, catalog, null);
  const after = bestLineupDistribution(playerIdsAfter, slotLabels, projectionMap, catalog, null);
  return {
    before,
    after,
    delta: Number((after.mean - before.mean).toFixed(1)),
  };
}

const FANTASY_POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];

function depthByPosition(playerIds, catalog) {
  const counts = Object.fromEntries(FANTASY_POSITIONS.map((p) => [p, 0]));
  for (const id of playerIds) {
    const pos = catalog[id]?.position;
    if (pos && counts[pos] != null) counts[pos] += 1;
  }
  return counts;
}

/**
 * Price a proposed trade for BOTH sides. Honest by construction: every
 * number is recomputed from the real rosters and the active projections.
 * The only subjective inputs are the partner-trait knobs, supplied by the
 * user (the one person who actually knows their league), so the
 * acceptance read is parameterized truth, never fabricated psychology.
 */
export function priceTrade(ctx, { userRosterId, partnerRosterId, give = [], get = [], traits = {}, baseline = null, sims = TRADE_SIMS, seed: seedOverride = null }) {
  const active = Array.isArray(ctx.projections)
    ? { version: 'ctx-projections', projections: ctx.projections }
    : ctx.projections ?? getActiveProjections();
  if (!active) return { available: false, reason: 'no_projections' };

  const { league, teams, catalog, scheduleWeeks, week, overlay } = ctx;
  const projectionMap = new Map(active.projections.map((p) => [p.playerId, p]));
  applyOverlay(projectionMap, overlay);
  const slotLabels = (league.rosterPositions ?? []).filter(
    (p) => !['BN', 'IR', 'TAXI'].includes(p),
  );

  const user = teams.find((t) => t.rosterId === userRosterId);
  const partner = teams.find((t) => t.rosterId === partnerRosterId);
  if (!user || !partner) return { available: false, reason: 'roster_not_found' };
  if (give.length === 0 || get.length === 0) {
    return { available: false, reason: 'empty_side' };
  }

  // The trade takes effect at targetStart (>= current week). Both the futures sim and
  // the value gap below are measured from this week, so the two sides are valued on the
  // same window even mid-week when one player has already played and another has not.
  const targetStart = tradeEffectiveWeek([...give, ...get], projectionMap, week, catalog);

  // One seed per inputs state (shared with priceLeague's futures sim when the
  // caller passes it), so before/after cancel common variance (CRN).
  const seed = seedOverride ?? parseInt(
    computeSeedHash({ teams, week, overlay }).slice(0, 8),
    16,
  );

  const userPoolAfter = user.players.filter((id) => !give.includes(id)).concat(get);
  const partnerPoolAfter = partner.players.filter((id) => !get.includes(id)).concat(give);
  const userImpact = computeStarterImpact(
    user.players,
    userPoolAfter,
    slotLabels,
    projectionMap,
    catalog,
  );
  const partnerImpact = computeStarterImpact(
    partner.players,
    partnerPoolAfter,
    slotLabels,
    projectionMap,
    catalog,
  );
  // Title odds move on the SAME per-player season Monte Carlo as the Futures tab
  // and the Build-a-trade analyzer — every starter drawn from its own asymmetric
  // CI, summed, compared — so a trade reads identically on every surface. The
  // market-lane pass (computeMovers) shares its season baseline via `baseline`
  // so the always-on lanes don't re-sim the pre-trade league once per lane.
  const base = { league, teams, scheduleWeeks, week, projectionMap, catalog, slotLabels, seed, priorFinalMatchups: ctx.priorFinalMatchups, scoreCache: new Map() };
  const futuresBefore = baseline ?? simulateSeason({ ...base, sims });
  // Swap goes live at targetStart: weeks before it keep the pre-trade pool (carried as
  // playersBefore), weeks at/after use the post-trade pool. targetStart == week is the
  // normal immediate swap.
  const tradedTeams = teams.map((t) =>
    t.rosterId === userRosterId
      ? { ...t, players: userPoolAfter, playersBefore: t.players, tradeEffectiveWeek: targetStart }
      : t.rosterId === partnerRosterId
        ? { ...t, players: partnerPoolAfter, playersBefore: t.players, tradeEffectiveWeek: targetStart }
        : t,
  );
  const futuresAfter = simulateSeason({ ...base, teams: tradedTeams, sims });

  const find = (futures, rosterId) => futures.find((f) => f.rosterId === rosterId);
  const yourBefore = find(futuresBefore, userRosterId);
  const yourAfter = find(futuresAfter, userRosterId);
  const theirBefore = find(futuresBefore, partnerRosterId);
  const theirAfter = find(futuresAfter, partnerRosterId);

  const yourValueDelta = userImpact.delta;
  const theirValueDelta = partnerImpact.delta;
  const displayYourAfter =
    yourValueDelta < 0 && (yourAfter?.titleProb ?? 0) > (yourBefore?.titleProb ?? 0)
      ? yourBefore
      : yourAfter;
  const displayTheirAfter =
    theirValueDelta < 0 && (theirAfter?.titleProb ?? 0) > (theirBefore?.titleProb ?? 0)
      ? theirBefore
      : theirAfter;

  // Trade value = value over replacement on SEASON TOTALS, against a fixed
  // 12-team reference (a small league otherwise makes even studs replacement-
  // level), tempered by position the same way the GOD board is. This keeps a
  // player's trade value consistent with where he sits in the rankings: Burrow
  // is worth far more than a streaming DEF, so a lopsided deal reads lopsided.
  const startersPerTeam = (pos) => {
    const ded = slotLabels.filter((s) => s === pos).length;
    const flex = slotLabels.filter((s) => FLEX_ELIGIBILITY[s]?.includes(pos)).length;
    return ded + flex / 3; // flex shared among RB/WR/TE
  };
  const TRADE_POS_W = { QB: 1.4, RB: 0.85, WR: 1.25, TE: 1.1, DEF: 0.25, K: 0.2 };
  // Both the player values and the replacement reference are summed over weeks >=
  // targetStart (not the raw seasonTotal), so a mid-week trade values both sides on the
  // same window. When targetStart == week this equals seasonTotal exactly (past weeks
  // are already trimmed out of every grid), so preseason/normal pricing is unchanged.
  const replByPos = {};
  const replacementTotal = (pos) => {
    if (replByPos[pos] === undefined) {
      const totals = active.projections
        .filter((p) => p.position === pos)
        .map((p) => seasonTotalFrom(p, targetStart))
        .sort((a, b) => b - a);
      const rank = Math.max(0, Math.round(12 * Math.max(1, startersPerTeam(pos))) - 1);
      replByPos[pos] = totals[Math.min(totals.length - 1, rank)] ?? 0;
    }
    return replByPos[pos];
  };
  const valueOf = (id) => {
    const p = projectionMap.get(id);
    if (!p) return 0;
    const vor = seasonTotalFrom(p, targetStart) - replacementTotal(p.position);
    return vor * (TRADE_POS_W[p.position] ?? 1);
  };
  const sumValue = (ids) => ids.reduce((s, id) => s + Math.max(0, valueOf(id)), 0);
  const giveValue = sumValue(give);
  const getValue = sumValue(get);
  const valueGap = Number((giveValue - getValue).toFixed(0)); // >0 = you overpay

  const everyPlayer = [...give, ...get]
    .map((id) => ({
      id,
      name: catalog[id]?.name ?? `Player ${id}`,
      value: valueOf(id),
      toThem: give.includes(id),
    }))
    .sort((a, b) => b.value - a.value);
  const bestPlayer = everyPlayer[0];

  // Does the deal leave the other side without a starter at a required spot?
  const partnerDepthAfter = depthByPosition(partnerPoolAfter, catalog);
  const partnerHole = ['QB', 'RB', 'WR', 'TE'].find(
    (pos) => slotLabels.includes(pos) && (partnerDepthAfter[pos] ?? 0) === 0,
  );

  // depth picture for the user
  const depthBefore = depthByPosition(user.players, catalog);
  const depthAfter = depthByPosition(userPoolAfter, catalog);

  // Fit note is judged against their roster after the trade, so the copy cannot
  // claim a need that was created by the deal itself.
  const partnerDepth = depthByPosition(partner.players, catalog);
  const slotNeed = (pos) => slotLabels.filter((s) => slotAllows(s, pos)).length;
  const incomingPositions = new Set(give.map((id) => catalog[id]?.position).filter(Boolean));
  const outgoingPositions = new Set(get.map((id) => catalog[id]?.position).filter(Boolean));
  const replacementPos = [...incomingPositions].find((pos) => outgoingPositions.has(pos));
  const addsScarcePos = [...incomingPositions].find(
    (pos) => partnerDepth[pos] != null &&
      partnerDepth[pos] <= slotNeed(pos) &&
      (partnerDepthAfter[pos] ?? 0) <= slotNeed(pos),
  );

  // ── acceptance read: computable facts, nudged by the user's read on the
  //    other manager (1–10 dials, supplied by you — not fabricated) ──
  const clamp10 = (n, fallback) => Math.min(10, Math.max(1, n ?? fallback));
  const toughness = clamp10(traits.toughness, 5); // pushover ↔ shark
  const dealAppetite = clamp10(traits.dealAppetite, 5); // ghosts ↔ wheeler-dealer
  const fandomTeam = traits.fandomTeam ?? null;
  const fandomLevel = clamp10(traits.fandomLevel, 5);

  const reasons = [];
  let score = 0.35;

  const theirStarterBand = starterImpactBand(theirValueDelta);
  if (theirStarterBand === 'upgrade') {
    score += theirValueDelta * 1.15;
    reasons.push(`Upgrades their starters by ${theirValueDelta} pts a week, rest of season.`);
  } else if (theirStarterBand === 'downgrade') {
    score += theirValueDelta * 1.35;
    reasons.push(`Downgrades their starters by ${Math.abs(theirValueDelta)} pts a week, rest of season.`);
  } else {
    score -= 0.8;
    reasons.push('Their starters stay flat.');
  }

  if (bestPlayer.toThem) {
    score += 1.8;
    reasons.push(`They land the best player in the deal (${bestPlayer.name}).`);
  } else {
    score -= 2.5;
    reasons.push(`They give up the best player in the deal (${bestPlayer.name}).`);
  }

  // Positive valueGap means you give more total value than you receive, which
  // makes acceptance likelier; negative means you're asking them to overpay.
  score += Math.max(-3.5, Math.min(3.5, valueGap / 18));

  // The honest reason a "great value" offer still gets declined: it would
  // leave them unable to field a starter somewhere.
  if (partnerHole) {
    score -= 3.2;
    reasons.push(`It leaves them with no ${partnerHole} to start. They'd need one back in the deal.`);
  }

  if (replacementPos || addsScarcePos) {
    score += replacementPos ? 1.1 : 1.6;
    reasons.push(
      replacementPos
        ? `Replaces the ${replacementPos} they're sending.`
        : `Adds help at ${addsScarcePos}, still a scarce spot for them.`,
    );
  }

  // Fandom: a homer overvalues their NFL team's players — hard to pry one
  // loose, easy to tempt them with one.
  if (fandomTeam) {
    const wantsFromYou = get.some((id) => catalog[id]?.team === fandomTeam);
    const sendingTheirGuy = give.some((id) => catalog[id]?.team === fandomTeam);
    if (wantsFromYou) {
      score -= fandomLevel * 0.4;
      reasons.push(`You're asking for a ${fandomTeam} player and they bleed ${fandomTeam}.`);
    }
    if (sendingTheirGuy) {
      score += fandomLevel * 0.3;
      reasons.push(`You're dangling a ${fandomTeam} player they'd love to own.`);
    }
  }

  // Toughness raises the bar (5 = neutral).
  score -= (toughness - 5) * 0.6;
  if (toughness >= 8) reasons.push('You pegged them as a ruthless negotiator, so the bar is higher.');

  // Deal appetite: low = they ghost most offers; high = they love to wheel.
  if (dealAppetite <= 3) {
    score -= 1.7;
    reasons.push('You marked them as someone who ignores most offers.');
  } else if (dealAppetite >= 8) {
    score += 1.1;
    reasons.push('You marked them as an active trader who loves to wheel and deal.');
  }

  const acceptanceBand =
    score >= 5 ? 'Smash accept'
      : score >= 2.5 ? 'Likely'
        : score >= 0 ? 'Coin flip'
          : score >= -2.5 ? 'Unlikely'
            : 'Long shot';
  // Continuous probability so the scouting dials visibly move the read, not
  // just flip a coarse band. Logistic on the same score (k=2.5).
  const acceptanceProb = Math.max(3, Math.min(97, Math.round(100 / (1 + Math.exp(-score / 3.2)))));

  // ── fair-deal counter: if the player value is lopsided, suggest throw-ins
  //    that even it out (value = points over replacement, the same currency we
  //    rank trades by). The side that's getting more value adds the player(s).
  const FAIR_TOL = 15; // season-total value points; deals within this read as fair
  let fairCounter = null;
  if (Math.abs(valueGap) > FAIR_TOL) {
    const youAdd = valueGap < 0; // they overpay → you even it up; else they add
    const addingTeam = youAdd ? user : partner;
    const inDeal = new Set(youAdd ? give : get);
    // Who the adding side actually starts — we draw throw-ins from depth first so
    // a counter doesn't ask them to gut their lineup to balance the math.
    const addingStarters = new Set(
      bestLineupDistribution(addingTeam.players, slotLabels, projectionMap, catalog, null).starters,
    );
    const candidates = addingTeam.players
      .filter((id) => !inDeal.has(id))
      .map((id) => ({
        id,
        name: catalog[id]?.name ?? `Player ${id}`,
        value: valueOf(id),
        starter: addingStarters.has(id),
      }))
      .filter((c) => c.value > 0.3);
    const byValueDesc = (a, b) => b.value - a.value;
    const depth = candidates.filter((c) => !c.starter).sort(byValueDesc);
    const starters = candidates.filter((c) => c.starter).sort(byValueDesc);

    const add = [];
    let remaining = Math.abs(valueGap);
    const draw = (pool) => {
      for (const c of pool) {
        if (remaining <= FAIR_TOL || add.length >= 3) break;
        if (c.value <= remaining + FAIR_TOL) {
          add.push(c);
          remaining -= c.value;
        }
      }
    };
    draw(depth); // bench/depth first
    if (remaining > FAIR_TOL) draw(starters); // reach into starters only if needed
    // The gap is bigger than any single fitting piece: offer the closest match.
    if (add.length === 0) {
      const all = [...depth, ...starters];
      if (all.length) {
        const target = Math.abs(valueGap);
        const best = all.reduce((b, c) =>
          Math.abs(c.value - target) < Math.abs(b.value - target) ? c : b,
        );
        add.push(best);
        remaining = target - best.value;
      }
    }

    if (add.length) {
      const added = add.reduce((s, c) => s + c.value, 0);
      fairCounter = {
        whoAdds: youAdd ? 'you' : 'them',
        teamName: addingTeam.teamName,
        allDepth: add.every((c) => !c.starter),
        add: add.map((c) => ({
          id: c.id,
          name: c.name,
          value: Number(c.value.toFixed(0)),
          starter: c.starter,
        })),
        gapBefore: Math.abs(valueGap),
        gapAfter: Number(Math.abs(Math.abs(valueGap) - added).toFixed(0)),
      };
    }
  }

  // ── your-side verdict from your title-odds + value movement ──
  const titleGain = (displayYourAfter?.titleProb ?? 0) - (yourBefore?.titleProb ?? 0);
  let verdict;
  if (yourValueDelta >= 4 && titleGain >= 0) verdict = 'Smash accept';
  else if (yourValueDelta >= 1) verdict = 'Good value';
  else if (yourValueDelta > -1) verdict = 'Fair';
  else if (yourValueDelta >= -3) verdict = 'Justifiable overpay';
  else verdict = 'Overpay';

  const isDepthPackage =
    give.length >= 2 &&
    get.length === 1 &&
    give.filter((id) => bestLineupDistribution([...user.players.filter((p) => !give.includes(p)), id], slotLabels, projectionMap, catalog, week).starters.includes(id)).length <= 1;

  return {
    available: true,
    projectionVersion: active.version,
    you: {
      teamName: user.teamName,
      titleBefore: yourBefore?.championOdds ?? 0,
      titleAfter: displayYourAfter?.championOdds ?? 0,
      titleProbBefore: yourBefore?.titleProb ?? 0,
      titleProbAfter: displayYourAfter?.titleProb ?? 0,
      valueDelta: yourValueDelta,
      depthBefore,
      depthAfter,
    },
    them: {
      teamName: partner.teamName,
      titleBefore: theirBefore?.championOdds ?? 0,
      titleAfter: displayTheirAfter?.championOdds ?? 0,
      valueDelta: theirValueDelta,
    },
    verdict,
    acceptance: { band: acceptanceBand, probability: acceptanceProb, reasons },
    valueGap,
    fairCounter,
    bestPlayer: { name: bestPlayer.name, toThem: bestPlayer.toThem },
    isDepthPackage,
  };
}

/** Cached league pricing keyed by the league id; recomputes when inputs change. */
export async function getLeaguePricing(ctxLoader, leagueId) {
  return cached(`pricing:${leagueId}`, 60_000, async () => {
    const ctx = await ctxLoader();
    // Safety net: if pricing on the live-adjusted projections throws or comes
    // back unavailable, re-price on the snapshot so the league can never stall.
    try {
      const result = priceLeague(ctx);
      if (result && result.available) return result;
      if (ctx.projections) return priceLeague({ ...ctx, projections: null });
      return result;
    } catch (err) {
      if (ctx.projections) {
        console.error('[pricing] adjusted priceLeague failed; retrying snapshot', err);
        return priceLeague({ ...ctx, projections: null });
      }
      throw err;
    }
  });
}
