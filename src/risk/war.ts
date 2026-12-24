/**
 * Fantasy Risk: the war.
 *
 * THE RULES (prototype, sequential turns)
 * The turn order is drawn once when the war starts and holds every round. A
 * turn is:
 *  1. Steal. Every region you hold COMPLETELY at the start of your turn lets
 *     you steal its value in players (Florida 1, Deep South 3, both 4) from
 *     any other team. A region you complete during your turn pays from your
 *     next turn on. Your roster grows past 9; any position. A team still in
 *     the game keeps at least MIN_ROSTER (7) players.
 *  2. Attack. You must attack one enemy territory that borders one of yours.
 *     Your whole roster plays their whole roster, one simulated week each
 *     (exact tie: random). Win and the territory is yours; lose and nothing
 *     else happens.
 * A team with no territories is eliminated; its players stay on the board and
 * anyone can steal them (all of them). The last team standing wins.
 *
 * HOW THE AI PLAYS
 * It scores a board for each team in steal units (one steal = one player a
 * turn):
 *  - a region held whole is worth its steal value for several turns, scaled
 *    by how likely it is to survive (the bordering enemies and their chance
 *    of beating this team);
 *  - a region partly held is worth progress toward that, growing with the
 *    square of the share held, so the last piece is worth the most;
 *  - every territory is worth a little on its own (it is somewhere to attack
 *    from and a step from elimination).
 * Its utility is its own score minus a weighted sum of every rival's, with
 * more weight on the leaders and on its neighbours, so it will break up a
 * region a rival is about to complete or already holds rather than only
 * grabbing for itself. Every legal attack is rated as chance to win times
 * the change in utility, with a little noise, and it takes the best (there
 * is no cost to losing, so it is pure expected value). For a steal it
 * re-rates the whole board with each candidate moved onto its roster: the
 * pick that most improves its position (holding its land, beating its
 * neighbours) while weakening the rivals it fears (leaders, neighbours) wins,
 * with a little noise. The weights (AiParams) were tuned by self-play.
 */
import { BORDERS, RISK_REGIONS } from '../data/riskMap';
import { POSITION_DIST, type RiskPlayer } from '../data/riskPlayers';
import { PLAYERS_BY_ID, REGION_OF, REGION_VALUE, USER_TEAM, drawScore, playerSd, rng, shuffle } from './engine';

export interface WarLog {
  n: number;
  round: number;
  team: number;
  kind: 'steal' | 'attack' | 'out' | 'win' | 'skip';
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
  stage: 'steal' | 'attack' | 'result' | 'over';
  stealsLeft: number;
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

export const stealsFor = (owner: Map<string, number>, team: number) =>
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
 * Self-play result (2026-12-24, 5 generations x 300 all-AI wars on 24
 * boards): this set beat the hand-set first version 55.3% +/- 3.1% of games
 * over 1,000 fresh head-to-head games (6 seats each; even is 50%). It
 * values held regions and plain territory more and worries about leaders
 * less than the hand-set weights did (holdTurns 3, progress 1.2,
 * perTerritory 0.35, attackRate 0.35, rivalBase 0.2, rivalLeader 0.45,
 * rivalNeighbour 0.15, pressure 0.1, noise 0.12).
 */
export const DEFAULT_AI: AiParams = {
  holdTurns: 4.78,
  progress: 1.34,
  perTerritory: 0.74,
  attackRate: 0.38,
  rivalBase: 0.15,
  rivalLeader: 0.15,
  rivalNeighbour: 0.03,
  pressure: 0.09,
  noise: 0.16,
};

/** Teams still in the game keep at least this many players. */
export const MIN_ROSTER = 7;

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

/** A team's board value in steal units, as judged with weights P. */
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

export function attackOptions(s: WarState, team: number, noiseSeed?: number): AttackOption[] {
  const owner = ownerMap(s);
  const teams = alive(s);
  const P = paramsOf(s, team);
  const beat = beatTable(s.rosters);
  const weights = rivalWeights(owner, team, teams, beat, P);
  const base = utility(owner, team, teams, weights, beat, P);
  const r = noiseSeed === undefined ? null : rng(noiseSeed);
  const seen = new Map<string, string>();
  for (const t of ALL) {
    if (owner.get(t) !== team) continue;
    for (const n of near(t)) {
      const o = owner.get(n);
      if (o !== undefined && o !== team && !seen.has(n)) seen.set(n, t);
    }
  }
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
    if (completes && region) notes.push(`completes ${region.name} (steal ${REGION_VALUE.get(region.id)})`);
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

/* -------------------------------------------------------------- steals -- */

export interface StealOption {
  id: string;
  from: number;
  value: number;
  why: string;
}

const anyStealable = (s: WarState, team: number) =>
  Object.keys(s.rosters)
    .map(Number)
    .some((v) => v !== team && stealable(s, v));

/** Can a player be stolen from team v right now? */
function stealable(s: WarState, v: number) {
  const n = (s.rosters[v] ?? []).length;
  return s.eliminated.includes(v) ? n > 0 : n > MIN_ROSTER;
}

/**
 * Every player a team may steal, best first for that team. Each candidate is
 * scored by what the move does to the stealer's whole position: its own
 * board (holding its regions, beating its neighbours) gets stronger and the
 * victim's gets weaker, weighted the way the AI weighs rivals (leaders and
 * neighbours count more). Players of eliminated teams stay in the game and
 * can be stolen; teams still playing keep at least MIN_ROSTER.
 */
export function stealOptions(s: WarState, team: number, noiseSeed?: number): StealOption[] {
  const owner = ownerMap(s);
  const teams = alive(s);
  const P = paramsOf(s, team);
  const beat = beatTable(s.rosters);
  const weights = rivalWeights(owner, team, teams, beat, P);
  const base = utility(owner, team, teams, weights, beat, P);
  const r = noiseSeed === undefined ? null : rng(noiseSeed);
  const pool: Array<{ id: string; from: number; m: number }> = [];
  for (const v of Object.keys(s.rosters).map(Number)) {
    if (v === team || !stealable(s, v)) continue;
    for (const id of s.rosters[v]) pool.push({ id, from: v, m: moments(pl(id)).m });
  }
  pool.sort((a, b) => b.m - a.m);
  const out: StealOption[] = pool.map((c, i) => {
    let gain = 0;
    if (i < 40) {
      // Re-rate the board with the player moved.
      const moved = {
        ...s.rosters,
        [c.from]: s.rosters[c.from].filter((x) => x !== c.id),
        [team]: [...(s.rosters[team] ?? []), c.id],
      };
      gain = utility(owner, team, teams, weights, beatTable(moved), P) - base;
    }
    const noise = r ? Math.exp(P.noise * (r() * 2 - 1)) : 1;
    const w = weights.get(c.from) ?? 0;
    const out = s.eliminated.includes(c.from);
    return {
      id: c.id,
      from: c.from,
      // Utility first; the player's points break ties and rank the rest.
      value: (gain + 0.01 * c.m) * noise,
      why: `${pl(c.id).name} (${c.m.toFixed(1)}) from ${objName(c.from)}${
        out ? ', out of the game' : w >= P.rivalBase + 0.35 ? ', a leader' : bordering(owner, team, c.from) ? ', a neighbour' : ''
      }`,
    };
  });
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
  const steals = stealsFor(owner, team);
  next.stealsLeft = steals;
  next.battle = null;
  next.stage = steals > 0 && anyStealable(next, team) ? 'steal' : 'attack';
  if (next.stage === 'attack' && !attackOptions(next, team).length) {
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
    stealsLeft: 0,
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

export function steal(s: WarState, id: string, why?: string): WarState {
  const team = onTurn(s);
  if (s.stage !== 'steal' || s.stealsLeft <= 0) return s;
  const from = Number(Object.entries(s.rosters).find(([, ids]) => ids.includes(id))?.[0]);
  if (Number.isNaN(from) || from === team || !stealable(s, from)) return s;
  const rosters = {
    ...s.rosters,
    [from]: s.rosters[from].filter((x) => x !== id),
    [team]: [...s.rosters[team], id],
  };
  const left = s.stealsLeft - 1;
  const next: WarState = {
    ...s,
    rosters,
    stealsLeft: left,
    counter: s.counter + 1,
    log: [
      ...s.log,
      entry(s, team, 'steal', `${warTeamName(team)} ${team === USER_TEAM ? 'steal' : 'steals'} ${pl(id).name} from ${objName(from)}.`, why),
    ],
  };
  if (left > 0 && anyStealable(next, team)) return next;
  const after = { ...next, stage: 'attack' as const };
  if (!attackOptions(after, team).length) {
    return { ...after, stage: 'result', log: [...after.log, entry(after, team, 'skip', `${warTeamName(team)} has nobody to attack.`)] };
  }
  return after;
}

export function attack(s: WarState, target: string, why?: string): WarState {
  const team = onTurn(s);
  if (s.stage !== 'attack') return s;
  const opt = attackOptions(s, team).find((o) => o.target === target);
  if (!opt) return s;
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
    // Out of the game, but its players stay on the board to be stolen.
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

/** One AI action (a steal, the attack, or ending the turn). */
export function aiStep(s: WarState): WarState {
  const team = onTurn(s);
  if (s.stage === 'steal') {
    const pick = stealOptions(s, team, (s.seed ^ ((s.counter + 7) * 2654435761)) >>> 0)[0];
    return pick ? steal(s, pick.id, pick.why) : { ...s, stage: 'attack' };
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
