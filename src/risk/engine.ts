/**
 * Fantasy Risk: the drafts and the AI drafters.
 *
 * HOW THE GAME VALUES A TEAM
 * A team is 9 starters: QB, RB, RB, WR, WR, TE, FLEX (RB/WR/TE), K, DEF. Every
 * player is worth his average PPR score per game this season, so a team's
 * strength is the sum of its 9 averages. A week is simulated by drawing each
 * player's score from this season's real weekly distribution at his position,
 * scaled to his average (see drawScore), and summing.
 *
 * HOW THE AI DRAFTS PLAYERS
 * The goal is the highest expected total across all 9 slots, not the best
 * player on the board. What matters is the drop-off: how much worse the best
 * player left at a position will be by the time the AI picks again. A QB
 * scoring 23 is not worth a first-round pick when the 12th QB still scores 17,
 * but the RB drop from 29 to 16 is steep, so RBs go early and kickers last.
 *
 * The AI does this by looking ahead rather than by rules of thumb. For each
 * position it could fill, it takes the best player available there, then plays
 * out the rest of the draft: every other team picks by value over replacement
 * (how far a player is above the last starter the league will need at his
 * position), honouring the slots they still have open. It keeps the pick whose
 * played-out draft leaves it the highest 9-man total. Each AI also carries a
 * little personal noise in how it rates players, so no two drafts are the same.
 *
 * HOW THE AI DRAFTS TERRITORIES
 * Each team takes 2 of the 32 territories in a second snake draft; 8 stay
 * neutral. A territory is worth what it does for the team's final map:
 *   - stacking: owning more of one region is worth more than spreading out,
 *     and a region you could complete is worth its trade value;
 *   - blocking: a territory in a region another team has started on spoils
 *     that team's run at it;
 *   - safety: territories that touch each other defend together, and every
 *     border with a rival is a way in.
 * The AI plays out the rest of the territory draft for each candidate, with
 * every other team grabbing whatever helps it most right now, and keeps the
 * candidate that leaves it the best map.
 */
import { BORDERS, RISK_REGIONS } from '../data/riskMap';
import { POSITION_DIST, RISK_PLAYERS, type RiskPlayer, type RiskPos } from '../data/riskPlayers';

export const TEAM_COUNT = 12;
export const USER_TEAM = 0;
export const TERRITORIES_EACH = 2;

export type Slot = 'QB' | 'RB' | 'WR' | 'TE' | 'FLEX' | 'K' | 'DEF';
export const SLOTS: Slot[] = ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'FLEX', 'K', 'DEF'];
export const ROUNDS = SLOTS.length;
const FLEX_OK: RiskPos[] = ['RB', 'WR', 'TE'];

export const PLAYERS_BY_ID = new Map(RISK_PLAYERS.map((p) => [p.id, p]));

/* ---------------------------------------------------------------- utils -- */

/** Small seeded PRNG so a draft can be replayed from its seed. */
export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

function gaussian(r: () => number) {
  const u = Math.max(r(), 1e-9);
  const v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function shuffle<T>(items: T[], r: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Team on the clock at overall pick `pick` (0-based) of a snake draft. */
export function snakeTeam(order: number[], pick: number) {
  const round = Math.floor(pick / order.length);
  const i = pick % order.length;
  return round % 2 === 0 ? order[i] : order[order.length - 1 - i];
}

/* -------------------------------------------------------------- lineups -- */

/** Seat a roster in the 9 slots. Extra RB/WR/TE go to FLEX. */
export function seat(roster: RiskPlayer[]) {
  const open = new Map<Slot, number>();
  for (const s of SLOTS) open.set(s, (open.get(s) ?? 0) + 1);
  const seated: Array<{ slot: Slot; player: RiskPlayer }> = [];
  const sorted = [...roster].sort((a, b) => b.avg - a.avg);
  const spill: RiskPlayer[] = [];
  for (const p of sorted) {
    if ((open.get(p.pos) ?? 0) > 0) {
      open.set(p.pos, (open.get(p.pos) ?? 0) - 1);
      seated.push({ slot: p.pos, player: p });
    } else spill.push(p);
  }
  for (const p of spill) {
    if (FLEX_OK.includes(p.pos) && (open.get('FLEX') ?? 0) > 0) {
      open.set('FLEX', 0);
      seated.push({ slot: 'FLEX', player: p });
    }
  }
  return { seated, open };
}

/** Positions a roster can still add a player at. */
export function openPositions(roster: RiskPlayer[]): Set<RiskPos> {
  const { open } = seat(roster);
  const out = new Set<RiskPos>();
  for (const pos of ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'] as RiskPos[]) {
    if ((open.get(pos) ?? 0) > 0) out.add(pos);
  }
  if ((open.get('FLEX') ?? 0) > 0) for (const p of FLEX_OK) out.add(p);
  return out;
}

export function teamExpected(roster: RiskPlayer[]) {
  return roster.reduce((s, p) => s + p.avg, 0);
}

/**
 * A player's weekly spread. It grows with his average (fitted per position on
 * this season's real weeks), so a 25-point receiver swings far more than a
 * 5-point one.
 */
export function playerSd(p: RiskPlayer) {
  const d = POSITION_DIST[p.pos];
  return Math.max(1, d.a + d.b * p.avg);
}

/**
 * One simulated score for one player: his average plus his spread times a
 * shape drawn from the real distribution of this season's weeks at his
 * position. That keeps the right skew (the occasional 40-point week) that a
 * normal curve misses, and never goes below what the position can score.
 */
export function drawScore(p: RiskPlayer, r: () => number) {
  const d = POSITION_DIST[p.pos];
  const x = r() * (d.q.length - 1);
  const i = Math.floor(x);
  const z = d.q[i] + (d.q[Math.min(i + 1, d.q.length - 1)] - d.q[i]) * (x - i);
  return Math.max(d.floor, p.avg + playerSd(p) * z);
}

/** One simulated week for a whole lineup. */
export function simulateWeek(roster: RiskPlayer[], r: () => number) {
  return roster.reduce((s, p) => s + drawScore(p, r), 0);
}

/** Expected total and an 80% range for one week (from 4,000 simulated weeks). */
export function teamRange(roster: RiskPlayer[]) {
  const mean = teamExpected(roster);
  const sd = Math.sqrt(roster.reduce((s, p) => s + playerSd(p) ** 2, 0));
  if (!roster.length) return { mean, sd, low: 0, high: 0 };
  const r = rng(roster.reduce((h, p) => h + p.id.length * 131 + Math.round(p.avg * 100), 7));
  const weeks = Array.from({ length: 4000 }, () => simulateWeek(roster, r)).sort((a, b) => a - b);
  return { mean, sd, low: weeks[400], high: weeks[3599] };
}

/* ---------------------------------------------------- replacement level -- */

/**
 * Value over replacement. The league starts 12 QB, 24 RB, 24 WR, 12 TE, 12 K
 * and 12 DEF, plus 12 FLEX spots that go to the best RB/WR/TE left after
 * those. A position's replacement level is the average of the first player
 * past the last starter: what you can still get there for free.
 */
function replacementLevels(pool: RiskPlayer[]) {
  const by = (pos: RiskPos) => pool.filter((p) => p.pos === pos).sort((a, b) => b.avg - a.avg);
  const base: Record<RiskPos, number> = { QB: 12, RB: 24, WR: 24, TE: 12, K: 12, DEF: 12 };
  const extra = FLEX_OK.flatMap((pos) => by(pos).slice(base[pos]))
    .sort((a, b) => b.avg - a.avg)
    .slice(0, TEAM_COUNT);
  const demand = { ...base };
  for (const p of extra) demand[p.pos] += 1;
  const level = {} as Record<RiskPos, number>;
  for (const pos of Object.keys(base) as RiskPos[]) {
    const list = by(pos);
    level[pos] = list[Math.min(demand[pos], list.length - 1)]?.avg ?? 0;
  }
  return level;
}

export const REPLACEMENT = replacementLevels(RISK_PLAYERS);
export const vorp = (p: RiskPlayer) => p.avg - REPLACEMENT[p.pos];

/* --------------------------------------------------------- player draft -- */

export interface DraftPick {
  pick: number;
  team: number;
  id: string;
  why?: string;
}

export interface PlayerDraftState {
  seed: number;
  order: number[];
  picks: DraftPick[];
}

/** An AI's personal taste: about +/- 0.6 points per player, fixed by the seed. */
function taste(seed: number, team: number, id: string) {
  let h = 2166136261 ^ seed ^ (team * 16777619);
  for (let i = 0; i < id.length; i += 1) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return 0.6 * gaussian(rng(h >>> 0));
}

export function newPlayerDraft(seed: number): PlayerDraftState {
  const r = rng(seed);
  const order = shuffle([...Array(TEAM_COUNT).keys()], r);
  return { seed, order, picks: [] };
}

export function rosters(state: { picks: DraftPick[] }) {
  const out: RiskPlayer[][] = Array.from({ length: TEAM_COUNT }, () => []);
  for (const p of state.picks) {
    const player = PLAYERS_BY_ID.get(p.id);
    if (player) out[p.team].push(player);
  }
  return out;
}

export const draftDone = (s: PlayerDraftState) => s.picks.length >= TEAM_COUNT * ROUNDS;
export const onClock = (s: PlayerDraftState) => snakeTeam(s.order, s.picks.length);

/** The greedy pick every team makes inside a look-ahead. */
function greedyPick(roster: RiskPlayer[], available: RiskPlayer[]) {
  const open = openPositions(roster);
  let best: RiskPlayer | null = null;
  let bestV = -Infinity;
  for (const p of available) {
    if (!open.has(p.pos)) continue;
    const v = vorp(p);
    if (v > bestV) {
      bestV = v;
      best = p;
    }
  }
  return best;
}

/** Play the draft out from here with greedy picks; return the 9-man totals. */
function playOut(order: number[], startPick: number, teams: RiskPlayer[][], available: RiskPlayer[]) {
  const ros = teams.map((t) => [...t]);
  const avail = [...available];
  const taken = new Set<string>();
  for (let pick = startPick; pick < TEAM_COUNT * ROUNDS; pick += 1) {
    const team = snakeTeam(order, pick);
    const p = greedyPick(
      ros[team],
      avail.filter((a) => !taken.has(a.id)),
    );
    if (!p) continue;
    ros[team].push(p);
    taken.add(p.id);
  }
  return ros.map(teamExpected);
}

/**
 * The AI's pick. Candidates are the best two players at every position the
 * team can still fill. Each is tried by playing out the rest of the draft;
 * the one that leaves this team the highest expected total wins.
 */
export function aiPlayerPick(state: PlayerDraftState, team: number) {
  const teams = rosters(state);
  const taken = new Set(state.picks.map((p) => p.id));
  const rated = (p: RiskPlayer) => ({ ...p, avg: p.avg + taste(state.seed, team, p.id) });
  const available = RISK_PLAYERS.filter((p) => !taken.has(p.id))
    .map(rated)
    .sort((a, b) => b.avg - a.avg);
  const open = openPositions(teams[team]);

  const candidates: RiskPlayer[] = [];
  for (const pos of open) {
    candidates.push(...available.filter((p) => p.pos === pos).slice(0, 2));
  }

  const results = candidates.map((c) => {
    const withC = teams.map((t, i) => (i === team ? [...t, c] : t));
    const totals = playOut(
      state.order,
      state.picks.length + 1,
      withC,
      available.filter((p) => p.id !== c.id),
    );
    return { c, total: totals[team] };
  });
  results.sort((a, b) => b.total - a.total);
  const best = results[0];
  const runnerUp = results.find((r) => r.c.pos !== best.c.pos);
  const real = PLAYERS_BY_ID.get(best.c.id) as RiskPlayer;
  const nextAtPos = available.filter((p) => p.pos === best.c.pos && p.id !== best.c.id);
  const picksUntilNext = picksToNextTurn(state.order, state.picks.length, team);
  const why =
    `${real.name} (${real.pos}, ${real.avg.toFixed(1)} a game). ` +
    `Playing the draft out, this leaves a projected 9-man total of ${best.total.toFixed(1)}` +
    (runnerUp
      ? `, against ${runnerUp.total.toFixed(1)} going ${runnerUp.c.pos} instead.`
      : '.') +
    (nextAtPos.length
      ? ` ${picksUntilNext} picks until my next turn; the next ${real.pos} on the board is ${nextAtPos[0].name} at ${PLAYERS_BY_ID.get(nextAtPos[0].id)?.avg.toFixed(1)}.`
      : '');
  return { id: best.c.id, why };
}

function picksToNextTurn(order: number[], pick: number, team: number) {
  for (let p = pick + 1; p < TEAM_COUNT * ROUNDS; p += 1) {
    if (snakeTeam(order, p) === team) return p - pick;
  }
  return 0;
}

/* ----------------------------------------------------- territory draft -- */

export const REGION_OF = new Map(RISK_REGIONS.flatMap((r) => r.teams.map((t) => [t, r] as const)));
const NEIGHBOURS = new Map<string, string[]>();
for (const [a, b] of BORDERS) {
  NEIGHBOURS.set(a, [...(NEIGHBOURS.get(a) ?? []), b]);
  NEIGHBOURS.set(b, [...(NEIGHBOURS.get(b) ?? []), a]);
}
export const neighboursOf = (abbr: string) => NEIGHBOURS.get(abbr) ?? [];

/** Region trade values by the sum rule (same as the board page). */
export const REGION_VALUE = new Map(
  RISK_REGIONS.map((r) => {
    const inside = new Set(r.teams);
    let front = 0;
    let routes = 0;
    for (const t of r.teams) {
      const out = neighboursOf(t).filter((n) => !inside.has(n)).length;
      if (out) front += 1;
      routes += out;
    }
    const score = r.teams.length + front + routes;
    return [r.id, score <= 11 ? 1 : score <= 18 ? 2 : 3] as const;
  }),
);

export interface TerritoryPick {
  pick: number;
  team: number;
  abbr: string;
  why?: string;
}

export interface TerritoryDraftState {
  seed: number;
  order: number[];
  picks: TerritoryPick[];
}

export function newTerritoryDraft(seed: number): TerritoryDraftState {
  const r = rng(seed * 7 + 3);
  return { seed, order: shuffle([...Array(TEAM_COUNT).keys()], r), picks: [] };
}

export const territoryDone = (s: TerritoryDraftState) => s.picks.length >= TEAM_COUNT * TERRITORIES_EACH;
export const territoryOnClock = (s: TerritoryDraftState) => snakeTeam(s.order, s.picks.length);

/**
 * How good a map is for one team.
 *  - Regions: for each region, its trade value times (share owned)^2, halved
 *    when another team also holds part of it. The square is what makes
 *    stacking beat spreading.
 *  - Contiguity: +0.4 for each border between two of the team's territories.
 *  - Exposure: -0.08 for each border with a rival-owned territory.
 */
export function mapValue(owner: Map<string, number>, team: number) {
  let v = 0;
  for (const r of RISK_REGIONS) {
    const mine = r.teams.filter((t) => owner.get(t) === team).length;
    if (!mine) continue;
    const rivals = r.teams.some((t) => owner.has(t) && owner.get(t) !== team);
    v += (REGION_VALUE.get(r.id) ?? 1) * (mine / r.teams.length) ** 2 * (rivals ? 0.5 : 1);
  }
  for (const [a, b] of BORDERS) {
    const oa = owner.get(a);
    const ob = owner.get(b);
    if (oa === team && ob === team) v += 0.4;
    else if ((oa === team && ob !== undefined) || (ob === team && oa !== undefined)) v -= 0.08;
  }
  return v;
}

const ALL_TERR = RISK_REGIONS.flatMap((r) => r.teams);

/** What a rival does inside a look-ahead: the territory that helps it most right now. */
function greedyTerritory(owner: Map<string, number>, team: number) {
  const base = mapValue(owner, team);
  let best = '';
  let bestGain = -Infinity;
  for (const t of ALL_TERR) {
    if (owner.has(t)) continue;
    owner.set(t, team);
    const gain = mapValue(owner, team) - base;
    owner.delete(t);
    if (gain > bestGain) {
      bestGain = gain;
      best = t;
    }
  }
  return best;
}

export function aiTerritoryPick(state: TerritoryDraftState, team: number) {
  const owner = new Map(state.picks.map((p) => [p.abbr, p.team]));
  const start = state.picks.length;
  const total = TEAM_COUNT * TERRITORIES_EACH;
  const results: Array<{ t: string; v: number; rivalsHurt: number }> = [];
  for (const t of ALL_TERR) {
    if (owner.has(t)) continue;
    const sim = new Map(owner);
    sim.set(t, team);
    for (let p = start + 1; p < total; p += 1) {
      const who = snakeTeam(state.order, p);
      const pickT = greedyTerritory(sim, who);
      if (pickT) sim.set(pickT, who);
    }
    // Blocking: how much this pick costs the rivals, measured on the same map.
    const without = new Map(owner);
    let rivalsHurt = 0;
    for (const o of new Set(owner.values())) {
      if (o === team) continue;
      const before = mapValue(without, o);
      without.set(t, team);
      rivalsHurt += before - mapValue(without, o);
      without.delete(t);
    }
    results.push({ t, v: mapValue(sim, team) + 0.5 * rivalsHurt, rivalsHurt });
  }
  results.sort((a, b) => b.v - a.v);
  const best = results[0];
  const region = REGION_OF.get(best.t);
  const mineInRegion = region?.teams.filter((x) => owner.get(x) === team).length ?? 0;
  const reasons: string[] = [];
  if (mineInRegion) reasons.push(`stacks with my ${mineInRegion} in ${region?.name}`);
  else reasons.push(`opens ${region?.name} (trades ${REGION_VALUE.get(region?.id ?? '')})`);
  if (best.rivalsHurt > 0.05) reasons.push('blocks a rival who started on that region');
  if (neighboursOf(best.t).some((n) => owner.get(n) === team)) reasons.push('borders my other territory');
  return { abbr: best.t, why: `${best.t}: ${reasons.join('; ')}.` };
}

/** Regions a team holds completely, and the players that earns it. */
export function regionsHeld(owner: Map<string, number>, team: number) {
  return RISK_REGIONS.filter((r) => r.teams.every((t) => owner.get(t) === team));
}
