/**
 * Fantasy Risk: bidding for the open territories.
 *
 * THE RULES
 * After the territory draft some territories are still open (8 in a 12-team
 * league). Every manager secretly sends each of his 9 players to one open
 * territory: all 9 on one, 6 and 3, one each, anything, but every player goes
 * somewhere. Bids are revealed together and every player scores one
 * simulated week. On each territory the highest total wins it (an exact tie
 * is settled at random). A team can win several. A territory nobody bid on
 * goes into another round, which everyone bids on again with their full
 * team, until every territory is owned.
 *
 * HOW THE AI BIDS
 * This is a Colonel Blotto game with dice: no split is best against
 * everything, so the AI reasons about what the others will do.
 *  1. Worth. For every team and every open territory it works out what
 *     winning it is worth to that team: what it adds to that team's map
 *     (region stacking, borders with its own land, exposure), what it takes
 *     from rivals (a region they were building), what it denies the team that
 *     wants it most, and a base value, since every territory counts once the
 *     war starts.
 *  2. Prediction. Each team starts by sending everything to its most valuable
 *     territory. Then, round after round, every team switches to its best
 *     reply to what the others are doing, so the AI expects rivals who also
 *     think ahead. You are modelled the same way.
 *  3. Best reply. For a team, it searches splits of its 9 players (moving one
 *     player at a time from several starting splits) for the one with the
 *     highest expected worth: the sum over territories of worth times the
 *     chance of winning it against the predicted bids.
 *  4. Taste. Each AI rates worth with its own random tilt, different every
 *     round, so its pattern cannot be learned and exploited.
 * The final reveal is not this approximation: every player's score is drawn
 * from the real distribution (engine drawScore).
 */
import { RISK_REGIONS } from '../data/riskMap';
import type { RiskPlayer } from '../data/riskPlayers';
import { TEAM_COUNT, USER_TEAM, drawScore, mapValue, playerSd, rng } from './engine';

export type Allocation = Record<string, string>; // player id -> territory abbr

export interface BidRound {
  seed: number;
  open: string[];
  /** Team index -> its allocation. */
  bids: Record<number, Allocation>;
  /** Player id -> his simulated score this round. */
  scores: Record<string, number>;
  /** Territory -> winning team, or null when nobody bid. */
  winners: Record<string, number | null>;
}

const ALL_TERR = RISK_REGIONS.flatMap((r) => r.teams);

export const openTerritories = (owner: Map<string, number>) => ALL_TERR.filter((t) => !owner.has(t));

export interface BiddingState {
  rounds: BidRound[];
  /** How many rounds have been fully revealed and applied to the map. */
  revealed: number;
}

/** Owners after the territory draft plus every revealed bidding round. */
export function ownersAfter(draft: Map<string, number>, bidding: BiddingState) {
  const owner = new Map(draft);
  bidding.rounds.slice(0, bidding.revealed).forEach((r) => {
    for (const [t, w] of Object.entries(r.winners)) if (w !== null) owner.set(t, w);
  });
  return owner;
}

export function biddingDone(draft: Map<string, number>, bidding: BiddingState) {
  return bidding.rounds.length === bidding.revealed && openTerritories(ownersAfter(draft, bidding)).length === 0;
}

/* ------------------------------------------------------------- worth ---- */

const BASE = 0.6; // every territory counts once the war starts

/** worth[team][territory]: what winning the territory is worth to that team. */
export function worthMatrix(owner: Map<string, number>, open: string[]) {
  const teams = [...Array(TEAM_COUNT).keys()];
  const baseVal = teams.map((t) => mapValue(owner, t));
  // Own gain for every team and territory.
  const gain = teams.map((team) =>
    open.map((t) => {
      owner.set(t, team);
      const g = mapValue(owner, team) - baseVal[team];
      owner.delete(t);
      return g;
    }),
  );
  return teams.map((team) =>
    open.map((t, k) => {
      // What my taking it costs rivals on today's map.
      owner.set(t, team);
      let hurt = 0;
      for (const o of teams) if (o !== team) hurt += Math.max(0, baseVal[o] - mapValue(owner, o));
      owner.delete(t);
      // Denial: the team that wants it most will not get it.
      let rivalBest = 0;
      for (const o of teams) if (o !== team) rivalBest = Math.max(rivalBest, gain[o][k]);
      return Math.max(0.05, BASE + gain[team][k] + 0.5 * hurt + 0.3 * rivalBest);
    }),
  );
}

/* -------------------------------------------------------- win chances -- */

function phi(x: number) {
  // Standard normal CDF (Abramowitz and Stegun 7.1.26).
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

interface Stack {
  mu: number;
  v: number;
}

/** Chance each bidder wins, from the bids' means and variances. */
function winChances(stacks: Map<number, Stack>) {
  const out = new Map<number, number>();
  const entries = [...stacks.entries()];
  if (entries.length === 1) {
    out.set(entries[0][0], 1);
    return out;
  }
  let total = 0;
  for (const [i, a] of entries) {
    let p = 1;
    for (const [j, b] of entries) {
      if (i === j) continue;
      p *= phi((a.mu - b.mu) / Math.sqrt(a.v + b.v + 1e-6));
    }
    out.set(i, p);
    total += p;
  }
  for (const [i, p] of out) out.set(i, total > 0 ? p / total : 1 / entries.length);
  return out;
}

function stacksFor(open: string[], allocs: Map<number, Allocation>, roster: (team: number) => RiskPlayer[]) {
  const per = new Map<string, Map<number, Stack>>();
  for (const t of open) per.set(t, new Map());
  for (const [team, alloc] of allocs) {
    for (const p of roster(team)) {
      const t = alloc[p.id];
      if (!t || !per.has(t)) continue;
      const m = per.get(t) as Map<number, Stack>;
      const s = m.get(team) ?? { mu: 0, v: 0 };
      s.mu += p.avg;
      s.v += playerSd(p) ** 2;
      m.set(team, s);
    }
  }
  return per;
}

/** Expected worth a team collects, given everybody's allocations. */
function expectedWorth(
  team: number,
  open: string[],
  worth: number[],
  allocs: Map<number, Allocation>,
  roster: (team: number) => RiskPlayer[],
) {
  const per = stacksFor(open, allocs, roster);
  let v = 0;
  open.forEach((t, k) => {
    const stacks = per.get(t) as Map<number, Stack>;
    if (!stacks.has(team)) return;
    v += worth[k] * (winChances(stacks).get(team) ?? 0);
  });
  return v;
}

/* ---------------------------------------------------------- best reply -- */

function bestReply(
  team: number,
  open: string[],
  worth: number[],
  allocs: Map<number, Allocation>,
  roster: (team: number) => RiskPlayer[],
  r: () => number,
) {
  const players = roster(team);
  const byWorth = open.map((t, k) => ({ t, w: worth[k] })).sort((a, b) => b.w - a.w);
  const starts: Allocation[] = [];
  // Everything on the most valuable territory.
  starts.push(Object.fromEntries(players.map((p) => [p.id, byWorth[0].t])));
  // Best two, strongest players on the top one.
  if (byWorth.length > 1) {
    const sorted = [...players].sort((a, b) => b.avg - a.avg);
    starts.push(Object.fromEntries(sorted.map((p, i) => [p.id, i < 6 ? byWorth[0].t : byWorth[1].t])));
  }
  // One spread across the top three.
  if (byWorth.length > 2) {
    starts.push(Object.fromEntries(players.map((p, i) => [p.id, byWorth[i % 3].t])));
  }
  // Whatever the team is doing now.
  const current = allocs.get(team);
  if (current) starts.push({ ...current });
  // A random one, to escape the obvious.
  starts.push(Object.fromEntries(players.map((p) => [p.id, open[Math.floor(r() * open.length)]])));

  let best: Allocation = starts[0];
  let bestV = -Infinity;
  const trial = new Map(allocs);
  for (const start of starts) {
    const a: Allocation = { ...start };
    trial.set(team, a);
    let v = expectedWorth(team, open, worth, trial, roster);
    for (let sweep = 0; sweep < 4; sweep += 1) {
      let improved = false;
      for (const p of players) {
        const was = a[p.id];
        let keep = was;
        for (const t of open) {
          if (t === was) continue;
          a[p.id] = t;
          const nv = expectedWorth(team, open, worth, trial, roster);
          if (nv > v + 1e-9) {
            v = nv;
            keep = t;
            improved = true;
          }
        }
        a[p.id] = keep;
      }
      if (!improved) break;
    }
    if (v > bestV) {
      bestV = v;
      best = { ...a };
    }
  }
  return { alloc: best, value: bestV };
}

/**
 * Every AI's bid, worked out together, plus a suggested split for the user.
 * The AIs never see the user's real bid: they plan against their model of
 * the user, who is assumed to think ahead the same way they do.
 */
export function planBids(
  owner: Map<string, number>,
  open: string[],
  roster: (team: number) => RiskPlayer[],
  seed: number,
) {
  const r = rng(seed);
  const worth = worthMatrix(owner, open);
  const tilt = (team: number) => worth[team].map((w) => w * Math.exp(0.25 * (r() * 2 - 1)));
  const allocs = new Map<number, Allocation>();
  for (let team = 0; team < TEAM_COUNT; team += 1) {
    const k = worth[team].indexOf(Math.max(...worth[team]));
    allocs.set(team, Object.fromEntries(roster(team).map((p) => [p.id, open[k]])));
  }
  // Rounds of best replies: each team answers what the others are doing.
  for (let round = 0; round < 3; round += 1) {
    for (let team = 0; team < TEAM_COUNT; team += 1) {
      allocs.set(team, bestReply(team, open, worth[team], allocs, roster, r).alloc);
    }
  }
  // Final bids: each AI answers the others with its own tilt on worth.
  const final = new Map(allocs);
  for (let team = 0; team < TEAM_COUNT; team += 1) {
    if (team === USER_TEAM) continue;
    final.set(team, bestReply(team, open, tilt(team), allocs, roster, r).alloc);
  }
  // A suggestion for the user, against the same predicted field.
  const suggestion = bestReply(USER_TEAM, open, worth[USER_TEAM], allocs, roster, r).alloc;
  return { bids: final, suggestion, worth, field: allocs };
}

/**
 * A team's chance of winning each territory with `alloc`, against the field
 * the AIs predicted (not their real, secret bids).
 */
export function fieldChances(
  team: number,
  alloc: Allocation,
  open: string[],
  field: Map<number, Allocation>,
  roster: (team: number) => RiskPlayer[],
) {
  const trial = new Map(field);
  trial.set(team, alloc);
  const per = stacksFor(open, trial, roster);
  const out: Record<string, number> = {};
  for (const t of open) {
    const stacks = per.get(t) as Map<number, Stack>;
    out[t] = stacks.has(team) ? winChances(stacks).get(team) ?? 0 : 0;
  }
  return out;
}

/** Score every bid player and award each territory. */
export function resolveRound(
  open: string[],
  bids: Map<number, Allocation>,
  roster: (team: number) => RiskPlayer[],
  seed: number,
) {
  const r = rng(seed * 31 + 11);
  const scores: Record<string, number> = {};
  const totals = new Map<string, Map<number, number>>();
  for (const t of open) totals.set(t, new Map());
  for (const [team, alloc] of bids) {
    for (const p of roster(team)) {
      const t = alloc[p.id];
      if (!t || !totals.has(t)) continue;
      const s = drawScore(p, r);
      scores[p.id] = s;
      const m = totals.get(t) as Map<number, number>;
      m.set(team, (m.get(team) ?? 0) + s);
    }
  }
  const winners: Record<string, number | null> = {};
  for (const t of open) {
    const m = totals.get(t) as Map<number, number>;
    if (!m.size) {
      winners[t] = null;
      continue;
    }
    const top = Math.max(...m.values());
    const tied = [...m.entries()].filter(([, v]) => v === top).map(([k]) => k);
    winners[t] = tied[Math.floor(r() * tied.length)];
  }
  return { scores, winners };
}
