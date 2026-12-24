/**
 * Fantasy Risk: the war.
 *
 * THE RULES (prototype, sequential turns)
 * The turn order is drawn once when the war starts and holds every round.
 * Every roster is always one legal lineup of 8 to 10 players: QB, 2 RB,
 * 2 WR, TE, K, DEF, plus one FLEX (RB, WR or TE) for each player past 8.
 * Everyone starts at 9. A turn is:
 *  1. Moves. Every region you hold COMPLETELY at the start of your turn gives
 *     you its value in moves (Florida 1, Deep South 3, both 4). While you
 *     have fewer than 10, a move is a STEAL: take an RB, WR or TE from a team
 *     still playing that has more than 8 (it must keep its core lineup).
 *     At 10 (or when nobody can be stolen from) a move is a TRADE: take one
 *     player from any other team (eliminated teams included) and send one of
 *     yours back; both lineups must stay legal. Positions need not match: a
 *     WR for an RB is fine when a FLEX absorbs it. Moves are optional. A
 *     region you complete during your turn pays from your next turn on.
 *  2. Attack. You must attack one enemy territory that borders one of yours.
 *     Your whole roster plays theirs, one simulated week each (exact tie:
 *     random). Win and the territory is yours; lose and nothing else happens.
 * A team with no territories is eliminated; its roster stays on the board
 * and anyone can still trade with it (it never plays again, and it can no
 * longer be stolen from).
 * The last team standing wins.
 *
 * HOW THE AI PLAYS
 * It scores a board for each team in trade units (one trade a turn):
 *  - a region held whole is worth its trade value for several turns, scaled
 *    by how likely it is to survive (the bordering enemies and their chance
 *    of beating this team);
 *  - a region partly held is worth progress toward that, growing with the
 *    square of the share held, so the last piece is worth the most;
 *  - every territory is worth a little on its own, and so is being able to
 *    beat the enemy land it touches.
 * Its utility is its own score minus a weighted sum of every rival's, with
 * more weight on the leaders and on its neighbours. Every legal attack is
 * rated as chance to win times the change in utility, with a little noise,
 * and it takes the best (there is no cost to losing). For a move (steal or
 * trade) it re-rates the whole board with each candidate done: it takes the one
 * that most improves its position while weakening the rivals it fears, and
 * passes when no deal helps. The weights (AiParams) are tuned by self-play.
 */
import { BORDERS, RISK_REGIONS } from '../data/riskMap';
import { POSITION_DIST, type RiskPlayer } from '../data/riskPlayers';
import { PLAYERS_BY_ID, REGION_OF, REGION_VALUE, USER_TEAM, drawScore, playerSd, rng, shuffle } from './engine';

export interface WarLog {
  n: number;
  round: number;
  team: number;
  kind: 'trade' | 'attack' | 'out' | 'win' | 'skip';
  text: string;
  why?: string;
}

export interface Battle {
  round: number;
  attacker: number;
  defender: number;
  from: string;
  target: string;
  att: Array<{ id: string; score: number }>;
  def: Array<{ id: string; score: number }>;
  attTotal: number;
  defTotal: number;
  attackerWon: boolean;
  pWin: number;
}

export interface WarState {
  seed: number;
  round: number;
  order: number[];
  turn: number;
  stage: 'trade' | 'attack' | 'result' | 'over';
  tradesLeft: number;
  owner: Record<string, number>;
  rosters: Record<number, string[]>;
  eliminated: number[];
  log: WarLog[];
  battle: Battle | null;
  counter: number;
  winner: number | null;
  /** Per-team AI weights (self-play only; the game uses DEFAULT_AI). */
  ai?: Record<number, AiParams>;
}

/* ------------------------------------------------------------ helpers --- */

const NEIGHBOURS = new Map<string, string[]>();
for (const [a, b] of BORDERS) {
  NEIGHBOURS.set(a, [...(NEIGHBOURS.get(a) ?? []), b]);
  NEIGHBOURS.set(b, [...(NEIGHBOURS.get(b) ?? []), a]);
}
const near = (t: string) => NEIGHBOURS.get(t) ?? [];
const ALL = RISK_REGIONS.flatMap((r) => r.teams);
const pl = (id: string) => PLAYERS_BY_ID.get(id) as RiskPlayer;
export const warTeamName = (t: number) => (t === USER_TEAM ? 'You' : `AI ${t}`);
const objName = (t: number) => (t === USER_TEAM ? 'you' : `AI ${t}`);

/** Exact mean and variance of one player's simulated score (drawScore). */
const MOMENTS = new Map<string, { m: number; v: number }>();
export function moments(p: RiskPlayer) {
  const hit = MOMENTS.get(p.id);
  if (hit) return hit;
  const d = POSITION_DIST[p.pos];
  const sd = playerSd(p);
  const N = 400;
  let s = 0;
  let s2 = 0;
  for (let k = 0; k < N; k += 1) {
    const x = ((k + 0.5) / N) * (d.q.length - 1);
    const i = Math.floor(x);
    const z = d.q[i] + (d.q[Math.min(i + 1, d.q.length - 1)] - d.q[i]) * (x - i);
    const y = Math.max(d.floor, p.avg + sd * z);
    s += y;
    s2 += y * y;
  }
  const m = s / N;
  const out = { m, v: Math.max(0, s2 / N - m * m) };
  MOMENTS.set(p.id, out);
  return out;
}

export function teamMoments(ids: string[]) {
  let m = 0;
  let v = 0;
  for (const id of ids) {
    const x = moments(pl(id));
    m += x.m;
    v += x.v;
  }
  return { m, v, sd: Math.sqrt(v) };
}

function phi(x: number) {
  const t = 1 / (1 + (0.3275911 * Math.abs(x)) / Math.SQRT2);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Chance roster A outscores roster B in one simulated week. */
export function beatProb(a: string[], b: string[]) {
  const A = teamMoments(a);
  const B = teamMoments(b);
  if (A.v + B.v < 1e-9) return A.m > B.m ? 1 : A.m < B.m ? 0 : 0.5;
  return phi((A.m - B.m) / Math.sqrt(A.v + B.v));
}

const ownerMap = (s: WarState) => new Map(Object.entries(s.owner));
export const alive = (s: WarState) =>
  [...new Set(Object.values(s.owner))].filter((t) => !s.eliminated.includes(t)).sort((a, b) => a - b);

/** Regions a team holds whole on this map. */
export function heldRegions(owner: Map<string, number>, team: number) {
  return RISK_REGIONS.filter((r) => r.teams.every((t) => owner.get(t) === team));
}

export const tradesFor = (owner: Map<string, number>, team: number) =>
  heldRegions(owner, team).reduce((n, r) => n + (REGION_VALUE.get(r.id) ?? 1), 0);

/* ----------------------------------------------------------- valuation -- */

/** The AI's weights. Tuned by self-play (scripts/risk/tune_war_ai.ts). */
export interface AiParams {
  /** Turns a held region is expected to keep paying. */
  holdTurns: number;
  /** Worth of a part-held region at 100% share (scaled by share squared). */
  progress: number;
  /** Worth of any one territory. */
  perTerritory: number;
  /** Chance a bordering enemy picks a given territory to attack. */
  attackRate: number;
  /** Weight on every rival's board value. */
  rivalBase: number;
  /** Extra weight on a rival, scaled by how close it is to the leader. */
  rivalLeader: number;
  /** Extra weight on a rival that borders us. */
  rivalNeighbour: number;
  /** Worth of being able to beat each bordering enemy territory. */
  pressure: number;
  /** Random tilt on each choice (log scale). */
  noise: number;
}

/**
 * Self-play result under the STEAL-TO-10-THEN-TRADE rules (2026-12-24, 10
 * generations x 600 all-AI wars on 24 boards, ranked by win rate): this set
 * beat the previous default 55.2% +/- 2.5% over 1,500 fresh head-to-head
 * games (6 seats each; even is 50%). Compared with it, it weighs hurting
 * rivals far more (a steal weakens the victim directly), neighbours above
 * all. Previous default (tuned under trades only): holdTurns 11.88,
 * progress 2.37, perTerritory 10.06, attackRate 0.3, rivalBase 0.12,
 * rivalLeader 0.05, rivalNeighbour 0.16, pressure 0.12, noise 0.1.
 */
export const DEFAULT_AI: AiParams = {
  holdTurns: 6.94,
  progress: 2.74,
  perTerritory: 4.19,
  attackRate: 0.25,
  rivalBase: 0.53,
  rivalLeader: 0.02,
  rivalNeighbour: 0.59,
  pressure: 0.06,
  noise: 0.05,
};


type Beat = (a: number, b: number) => number;

function beatTable(rosters: Record<number, string[]>): Beat {
  const mom = new Map<number, { m: number; v: number }>();
  const get = (t: number) => {
    let x = mom.get(t);
    if (!x) {
      x = teamMoments(rosters[t] ?? []);
      mom.set(t, x);
    }
    return x;
  };
  const cache = new Map<number, number>();
  return (a, b) => {
    const k = a * 64 + b;
    let v = cache.get(k);
    if (v === undefined) {
      const A = get(a);
      const B = get(b);
      v = A.v + B.v < 1e-9 ? (A.m > B.m ? 1 : A.m < B.m ? 0 : 0.5) : phi((A.m - B.m) / Math.sqrt(A.v + B.v));
      cache.set(k, v);
    }
    return v;
  };
}

/** Chance a territory survives until its owner's next turn. */
function holdChance(owner: Map<string, number>, t: string, team: number, beat: Beat, P: AiParams) {
  const enemies = new Set<number>();
  for (const n of near(t)) {
    const o = owner.get(n);
    if (o !== undefined && o !== team) enemies.add(o);
  }
  let hold = 1;
  for (const o of enemies) hold *= 1 - P.attackRate * beat(o, team);
  return hold;
}

/** A team's board value in trade units, as judged with weights P. */
export function boardValue(owner: Map<string, number>, team: number, beat: Beat, P: AiParams = DEFAULT_AI) {
  let v = 0;
  let any = false;
  for (const r of RISK_REGIONS) {
    const mine = r.teams.filter((t) => owner.get(t) === team);
    if (!mine.length) continue;
    any = true;
    const holds = mine.map((t) => holdChance(owner, t, team, beat, P));
    const avgHold = holds.reduce((s, h) => s + h, 0) / holds.length;
    const S = REGION_VALUE.get(r.id) ?? 1;
    if (mine.length === r.teams.length) {
      // Whole region: pays every turn it survives.
      v += S * P.holdTurns * holds.reduce((p, h) => p * h, 1) ** 0.5;
    } else {
      v += S * P.progress * (mine.length / r.teams.length) ** 2 * avgHold;
    }
    v += P.perTerritory * holds.reduce((s, h) => s + h, 0);
  }
  if (!any) return -4; // elimination is the worst outcome
  // Pressure: how well this team can beat the enemy land it touches.
  if (P.pressure) {
    const seen = new Set<string>();
    for (const t of ALL) {
      if (owner.get(t) !== team) continue;
      for (const n of near(t)) {
        const o = owner.get(n);
        if (o === undefined || o === team || seen.has(n)) continue;
        seen.add(n);
        v += P.pressure * beat(team, o);
      }
    }
  }
  return v;
}

function bordering(owner: Map<string, number>, a: number, b: number) {
  for (const t of ALL) {
    if (owner.get(t) !== a) continue;
    if (near(t).some((n) => owner.get(n) === b)) return true;
  }
  return false;
}

/** How much a team cares about each rival's strength (leaders and neighbours count more). */
function rivalWeights(owner: Map<string, number>, team: number, teams: number[], beat: Beat, P: AiParams) {
  const vals = new Map(teams.map((t) => [t, Math.max(0, boardValue(owner, t, beat, P))]));
  const top = Math.max(1e-6, ...teams.filter((t) => t !== team).map((t) => vals.get(t) ?? 0));
  const w = new Map<number, number>();
  for (const o of teams) {
    if (o === team) continue;
    w.set(
      o,
      P.rivalBase + P.rivalLeader * ((vals.get(o) ?? 0) / top) + (bordering(owner, team, o) ? P.rivalNeighbour : 0),
    );
  }
  return w;
}

function utility(
  owner: Map<string, number>,
  team: number,
  teams: number[],
  weights: Map<number, number>,
  beat: Beat,
  P: AiParams,
) {
  let u = boardValue(owner, team, beat, P);
  for (const o of teams) if (o !== team) u -= (weights.get(o) ?? 0) * Math.max(-4, boardValue(owner, o, beat, P));
  return u;
}

const paramsOf = (s: WarState, team: number) => s.ai?.[team] ?? DEFAULT_AI;

/* ------------------------------------------------------------- attacks -- */

export interface AttackOption {
  target: string;
  from: string;
  defender: number;
  pWin: number;
  attMean: number;
  attSd: number;
  defMean: number;
  defSd: number;
  score: number;
  notes: string[];
}

/** Enemy territories a team can attack, each with one of its own that borders it. */
function targets(s: WarState, team: number) {
  const seen = new Map<string, string>();
  for (const t of ALL) {
    if (s.owner[t] !== team) continue;
    for (const n of near(t)) {
      const o = s.owner[n];
      if (o !== undefined && o !== team && !seen.has(n)) seen.set(n, t);
    }
  }
  return seen;
}

export function attackOptions(s: WarState, team: number, noiseSeed?: number): AttackOption[] {
  const owner = ownerMap(s);
  const teams = alive(s);
  const P = paramsOf(s, team);
  const beat = beatTable(s.rosters);
  const weights = rivalWeights(owner, team, teams, beat, P);
  const base = utility(owner, team, teams, weights, beat, P);
  const r = noiseSeed === undefined ? null : rng(noiseSeed);
  const seen = targets(s, team);
  const me = teamMoments(s.rosters[team] ?? []);
  const out: AttackOption[] = [];
  const heldBefore = new Set(heldRegions(owner, team).map((x) => x.id));
  for (const [target, from] of seen) {
    const defender = owner.get(target) as number;
    const them = teamMoments(s.rosters[defender] ?? []);
    const pWin = beat(team, defender);
    const region = REGION_OF.get(target);
    const defHeld = region ? region.teams.every((t) => owner.get(t) === defender) : false;
    owner.set(target, team);
    const gain = utility(owner, team, teams, weights, beat, P) - base;
    const completes = region ? region.teams.every((t) => owner.get(t) === team) && !heldBefore.has(region.id) : false;
    const mineNow = region ? region.teams.filter((t) => owner.get(t) === team).length : 0;
    const defLeft = ALL.filter((t) => owner.get(t) === defender).length;
    owner.set(target, defender);
    const notes: string[] = [];
    if (completes && region) notes.push(`completes ${region.name} (${REGION_VALUE.get(region.id)} ${REGION_VALUE.get(region.id) === 1 ? 'move' : 'moves'} a turn)`);
    else if (region && mineNow > 1) notes.push(`${mineNow} of ${region.teams.length} in ${region.name}`);
    if (defHeld && region) notes.push(`breaks ${defender === USER_TEAM ? 'your' : `AI ${defender}'s`} ${region.name}`);
    if (defLeft === 0) notes.push(`eliminates ${defender === USER_TEAM ? 'you' : warTeamName(defender)}`);
    const noise = r ? Math.exp(P.noise * (r() * 2 - 1)) : 1;
    out.push({
      target,
      from,
      defender,
      pWin,
      attMean: me.m,
      attSd: me.sd,
      defMean: them.m,
      defSd: them.sd,
      score: pWin * gain * noise,
      notes,
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

export function aiAttack(s: WarState, team: number) {
  const opts = attackOptions(s, team, (s.seed ^ (s.counter * 2654435761)) >>> 0);
  return opts[0] ?? null;
}

/* -------------------------------------------------------------- trades -- */

/** Roster limits: 8 is the core lineup with no FLEX, 10 has two FLEX spots. */
export const MIN_ROSTER = 8;
export const MAX_ROSTER = 10;

/**
 * Is this one legal lineup? QB, 2 RB, 2 WR, TE, K, DEF, plus one FLEX (RB,
 * WR or TE) for every player past 8, between 8 and 10 players.
 */
export function lineupLegal(ids: string[]) {
  if (ids.length < MIN_ROSTER || ids.length > MAX_ROSTER) return false;
  let qb = 0;
  let rb = 0;
  let wr = 0;
  let te = 0;
  let k = 0;
  let def = 0;
  for (const id of ids) {
    const p = pl(id).pos;
    if (p === 'QB') qb += 1;
    else if (p === 'RB') rb += 1;
    else if (p === 'WR') wr += 1;
    else if (p === 'TE') te += 1;
    else if (p === 'K') k += 1;
    else def += 1;
  }
  return qb === 1 && k === 1 && def === 1 && rb >= 2 && wr >= 2 && te >= 1;
}

const swapIn = (ids: string[], out: string, inn: string) => ids.map((x) => (x === out ? inn : x));

/** Would sending `give` for `take` leave both lineups legal? */
export function tradeLegal(s: WarState, team: number, take: string, give: string, known?: number) {
  const from = known ?? ownerOfPlayer(s, take);
  if (from === null || from === team) return false;
  if (!(s.rosters[team] ?? []).includes(give)) return false;
  return (
    lineupLegal(swapIn(s.rosters[team], give, take)) && lineupLegal(swapIn(s.rosters[from], take, give))
  );
}

/**
 * Could `team` steal `take` (no player back)? Only from a team still playing
 * that has more than 8, only while the thief has fewer than 10, and both
 * lineups must stay legal (so only an RB, WR or TE the victim can spare).
 */
export function stealLegal(s: WarState, team: number, take: string, known?: number) {
  const from = known ?? ownerOfPlayer(s, take);
  if (from === null || from === team || s.eliminated.includes(from)) return false;
  const mine = s.rosters[team] ?? [];
  const theirs = s.rosters[from] ?? [];
  if (mine.length >= MAX_ROSTER || theirs.length <= MIN_ROSTER) return false;
  return lineupLegal([...mine, take]) && lineupLegal(theirs.filter((x) => x !== take));
}

/** Every player a team could steal right now. */
export function legalSteals(s: WarState, team: number) {
  const out: Array<{ id: string; from: number }> = [];
  if ((s.rosters[team] ?? []).length >= MAX_ROSTER) return out;
  for (const v of alive(s)) {
    if (v === team) continue;
    for (const id of s.rosters[v] ?? []) if (stealLegal(s, team, id, v)) out.push({ id, from: v });
  }
  return out;
}

/**
 * What a team's next move is: a steal while it has fewer than 10 (and there
 * is someone it can steal from), otherwise a trade.
 */
export function moveKind(s: WarState, team: number): 'steal' | 'trade' {
  return legalSteals(s, team).length ? 'steal' : 'trade';
}

function ownerOfPlayer(s: WarState, id: string) {
  for (const [t, ids] of Object.entries(s.rosters)) if (ids.includes(id)) return Number(t);
  return null;
}

/** Players of a team that could go out in exchange for `take`, worst first. */
export function legalGives(s: WarState, team: number, take: string, from?: number) {
  const known = from ?? ownerOfPlayer(s, take) ?? undefined;
  return (s.rosters[team] ?? [])
    .filter((give) => tradeLegal(s, team, take, give, known))
    .sort((a, b) => moments(pl(a)).m - moments(pl(b)).m);
}

/** How many of the best-scoring candidate deals get the full board re-rate. */
const TRADE_RERATES = 15;

export interface TradeOption {
  take: string;
  /** Who goes back; null for a steal. */
  give: string | null;
  from: number;
  value: number;
  why: string;
}

/** The steals a team can make, best first for that team (same rating as trades). */
function stealOptions(s: WarState, team: number, noiseSeed?: number): TradeOption[] {
  const owner = ownerMap(s);
  const teams = alive(s);
  const P = paramsOf(s, team);
  const beat = beatTable(s.rosters);
  const weights = rivalWeights(owner, team, teams, beat, P);
  const base = utility(owner, team, teams, weights, beat, P);
  const r = noiseSeed === undefined ? null : rng(noiseSeed);
  const pool = legalSteals(s, team)
    .map((c) => ({ ...c, m: moments(pl(c.id)).m }))
    .sort((a, b) => b.m - a.m);
  const out: TradeOption[] = [];
  for (const c of pool) {
    let gain = 0;
    if (out.length < TRADE_RERATES) {
      const moved = {
        ...s.rosters,
        [c.from]: s.rosters[c.from].filter((x) => x !== c.id),
        [team]: [...s.rosters[team], c.id],
      };
      gain = utility(owner, team, teams, weights, beatTable(moved), P) - base;
    }
    const noise = r ? Math.exp(P.noise * (r() * 2 - 1)) : 1;
    const w = weights.get(c.from) ?? 0;
    out.push({
      take: c.id,
      give: null,
      from: c.from,
      value: (gain + 0.01 * c.m) * noise,
      why: `${pl(c.id).name} (${c.m.toFixed(1)}) from ${objName(c.from)}${
        w >= P.rivalBase + 0.35 ? ', weakening a leader' : bordering(owner, team, c.from) ? ', weakening a neighbour' : ''
      }`,
    });
  }
  return out.sort((a, b) => b.value - a.value);
}

/** The team's next move options: steals while under 10, otherwise trades. */
export function moveOptions(s: WarState, team: number, noiseSeed?: number): TradeOption[] {
  return moveKind(s, team) === 'steal' ? stealOptions(s, team, noiseSeed) : tradeOptions(s, team, noiseSeed);
}

/**
 * The deals a team can make, best first for that team. For each player it
 * could take it sends back its weakest legal player (that costs it least and
 * helps the other side least), then re-rates the whole board with the deal
 * done: its own position up, the rivals it fears down. Only deals that gain
 * points are listed.
 */
export function tradeOptions(s: WarState, team: number, noiseSeed?: number): TradeOption[] {
  const owner = ownerMap(s);
  const teams = alive(s);
  const P = paramsOf(s, team);
  const beat = beatTable(s.rosters);
  const weights = rivalWeights(owner, team, teams, beat, P);
  const base = utility(owner, team, teams, weights, beat, P);
  const r = noiseSeed === undefined ? null : rng(noiseSeed);
  const myWorst = Math.min(...(s.rosters[team] ?? []).map((id) => moments(pl(id)).m));
  const pool: Array<{ id: string; from: number; m: number }> = [];
  // Any team, including eliminated ones (their rosters stay on the board).
  for (const v of Object.keys(s.rosters).map(Number)) {
    if (v === team) continue;
    for (const id of s.rosters[v] ?? []) {
      const m = moments(pl(id)).m;
      if (m > myWorst) pool.push({ id, from: v, m });
    }
  }
  pool.sort((a, b) => b.m - a.m);
  const out: TradeOption[] = [];
  for (const c of pool) {
    const give = legalGives(s, team, c.id, c.from)[0];
    if (!give) continue;
    const gm = moments(pl(give)).m;
    if (c.m <= gm) continue;
    let gain = 0;
    if (out.length < TRADE_RERATES) {
      const moved = {
        ...s.rosters,
        [c.from]: swapIn(s.rosters[c.from], c.id, give),
        [team]: swapIn(s.rosters[team], give, c.id),
      };
      gain = utility(owner, team, teams, weights, beatTable(moved), P) - base;
    }
    const noise = r ? Math.exp(P.noise * (r() * 2 - 1)) : 1;
    const w = weights.get(c.from) ?? 0;
    out.push({
      take: c.id,
      give,
      from: c.from,
      value: (gain + 0.01 * (c.m - gm)) * noise,
      why: `${pl(c.id).name} (${c.m.toFixed(1)}) from ${objName(c.from)} for ${pl(give).name} (${gm.toFixed(1)})${
        w >= P.rivalBase + 0.35 ? ', weakening a leader' : bordering(owner, team, c.from) ? ', weakening a neighbour' : ''
      }`,
    });
  }
  return out.sort((a, b) => b.value - a.value);
}

/* ---------------------------------------------------------- the flow --- */

function startTurn(s: WarState): WarState {
  const next = { ...s };
  // Skip anyone eliminated since the order was drawn.
  while (next.turn < next.order.length && next.eliminated.includes(next.order[next.turn])) next.turn += 1;
  if (next.turn >= next.order.length) {
    const left = alive(next);
    if (left.length <= 1) return { ...next, stage: 'over', winner: left[0] ?? null };
    // The order drawn at the start of the war holds for every round.
    next.round += 1;
    next.turn = 0;
    while (next.eliminated.includes(next.order[next.turn])) next.turn += 1;
  }
  const team = next.order[next.turn];
  const owner = ownerMap(next);
  const trades = tradesFor(owner, team);
  next.tradesLeft = trades;
  next.battle = null;
  next.stage = trades > 0 ? 'trade' : 'attack';
  if (next.stage === 'attack' && !targets(next, team).size) {
    next.log = [...next.log, entry(next, team, 'skip', `${warTeamName(team)} has nobody to attack.`)];
    next.stage = 'result';
  }
  return next;
}

function entry(s: WarState, team: number, kind: WarLog['kind'], text: string, why?: string): WarLog {
  return { n: s.log.length, round: s.round, team, kind, text, why };
}

export function newWar(seed: number, owner: Map<string, number>, rosters: RiskPlayer[][]): WarState {
  const r = rng((seed ^ 0x5bd1e995) >>> 0);
  const teams = [...new Set(owner.values())].sort((a, b) => a - b);
  return startTurn({
    seed,
    round: 1,
    order: shuffle(teams, r),
    turn: 0,
    stage: 'attack',
    tradesLeft: 0,
    owner: Object.fromEntries(owner),
    rosters: Object.fromEntries(rosters.map((ros, t) => [t, ros.map((p) => p.id)])),
    eliminated: [],
    log: [],
    battle: null,
    counter: 0,
    winner: null,
  });
}

export const onTurn = (s: WarState) => s.order[s.turn];

function toAttack(s: WarState): WarState {
  const team = onTurn(s);
  const after = { ...s, stage: 'attack' as const, tradesLeft: 0 };
  if (!targets(after, team).size) {
    return { ...after, stage: 'result', log: [...after.log, entry(after, team, 'skip', `${warTeamName(team)} has nobody to attack.`)] };
  }
  return after;
}

/**
 * One move: take `take` and send `give` back (a trade), or with `give` null
 * just take him (a steal, only while the team has fewer than 10). Both
 * lineups must stay legal.
 */
export function trade(s: WarState, take: string, give: string | null, why?: string): WarState {
  const team = onTurn(s);
  if (s.stage !== 'trade' || s.tradesLeft <= 0) return s;
  const kind = moveKind(s, team);
  if (give === null ? kind !== 'steal' || !stealLegal(s, team, take) : kind !== 'trade' || !tradeLegal(s, team, take, give)) {
    return s;
  }
  const from = ownerOfPlayer(s, take) as number;
  const rosters =
    give === null
      ? { ...s.rosters, [from]: s.rosters[from].filter((x) => x !== take), [team]: [...s.rosters[team], take] }
      : { ...s.rosters, [from]: swapIn(s.rosters[from], take, give), [team]: swapIn(s.rosters[team], give, take) };
  const text =
    give === null
      ? `${warTeamName(team)} ${team === USER_TEAM ? 'steal' : 'steals'} ${pl(take).name.replace(/\.$/, '')} from ${objName(from)}.`
      : `${warTeamName(team)} ${team === USER_TEAM ? 'take' : 'takes'} ${pl(take).name} from ${objName(from)} for ${pl(give).name.replace(/\.$/, '')}.`;
  const left = s.tradesLeft - 1;
  const next: WarState = {
    ...s,
    rosters,
    tradesLeft: left,
    counter: s.counter + 1,
    log: [
      ...s.log,
      entry(s, team, 'trade', text, why),
    ],
  };
  return left > 0 ? next : toAttack(next);
}

/** Pass on the rest of this turn's trades. */
export function skipTrades(s: WarState): WarState {
  if (s.stage !== 'trade') return s;
  return toAttack(s);
}

export function attack(s: WarState, target: string, why?: string): WarState {
  const team = onTurn(s);
  if (s.stage !== 'attack') return s;
  // Only the target's owner, a bordering territory and the odds are needed
  // here, so skip rating every option again.
  const from = targets(s, team).get(target);
  if (!from) return s;
  const opt = {
    from,
    defender: s.owner[target],
    pWin: beatProb(s.rosters[team] ?? [], s.rosters[s.owner[target]] ?? []),
  };
  const r = rng((s.seed ^ ((s.counter + 1) * 2246822519)) >>> 0);
  const att = (s.rosters[team] ?? []).map((id) => ({ id, score: drawScore(pl(id), r) }));
  const def = (s.rosters[opt.defender] ?? []).map((id) => ({ id, score: drawScore(pl(id), r) }));
  const attTotal = att.reduce((x, p) => x + p.score, 0);
  const defTotal = def.reduce((x, p) => x + p.score, 0);
  const attackerWon = attTotal > defTotal || (attTotal === defTotal && r() < 0.5);
  const owner = { ...s.owner };
  if (attackerWon) owner[target] = team;
  const log = [
    ...s.log,
    entry(
      s,
      team,
      'attack',
      `${warTeamName(team)} ${team === USER_TEAM ? 'attack' : 'attacks'} ${target} (${objName(opt.defender)}) from ${opt.from}: ${attTotal.toFixed(1)} to ${defTotal.toFixed(1)}, ${
        attackerWon ? 'takes it' : 'held'
      }.`,
      why,
    ),
  ];
  const eliminated = [...s.eliminated];
  const rosters = s.rosters;
  if (attackerWon && !Object.values(owner).includes(opt.defender)) {
    // Out of the game, but its roster stays on the board for trades.
    eliminated.push(opt.defender);
    log.push(entry({ ...s, log }, opt.defender, 'out', `${warTeamName(opt.defender)} ${opt.defender === USER_TEAM ? 'are' : 'is'} eliminated.`));
  }
  const next: WarState = {
    ...s,
    owner,
    rosters,
    eliminated,
    log,
    counter: s.counter + 1,
    stage: 'result',
    battle: {
      round: s.round,
      attacker: team,
      defender: opt.defender,
      from: opt.from,
      target,
      att,
      def,
      attTotal,
      defTotal,
      attackerWon,
      pWin: opt.pWin,
    },
  };
  const left = alive(next);
  if (left.length <= 1) {
    return { ...next, stage: 'over', winner: left[0] ?? null, log: [...next.log, entry(next, left[0] ?? -1, 'win', `${warTeamName(left[0] ?? -1)} ${left[0] === USER_TEAM ? 'win' : 'wins'} the board.`)] };
  }
  return next;
}

export function endTurn(s: WarState): WarState {
  if (s.stage !== 'result') return s;
  return startTurn({ ...s, turn: s.turn + 1 });
}

/** One AI action (a trade, the attack, or ending the turn). */
export function aiStep(s: WarState): WarState {
  const team = onTurn(s);
  if (s.stage === 'trade') {
    const pick = moveOptions(s, team, (s.seed ^ ((s.counter + 7) * 2654435761)) >>> 0)[0];
    // Pass when no deal improves its position.
    return pick && pick.value > 0 ? trade(s, pick.take, pick.give, pick.why) : skipTrades(s);
  }
  if (s.stage === 'attack') {
    const pick = aiAttack(s, team);
    if (!pick) return { ...s, stage: 'result' };
    const why = [`${Math.round(pick.pWin * 100)}% to win`, ...pick.notes].join(', ');
    return attack(s, pick.target, why);
  }
  if (s.stage === 'result') return endTurn(s);
  return s;
}
