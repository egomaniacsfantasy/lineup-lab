/**
 * Fantasy Risk: the war.
 *
 * THE RULES (prototype, sequential turns)
 * Every round the surviving teams play in a new random order. A turn is:
 *  1. Steal. Every region you hold COMPLETELY at the start of your turn lets
 *     you steal its value in players (Florida 1, Deep South 3, both 4) from
 *     any other team. A region you complete during your turn pays from your
 *     next turn on. Your roster grows past 9; any position. A team keeps its
 *     last player.
 *  2. Attack. You must attack one enemy territory that borders one of yours.
 *     Your whole roster plays their whole roster, one simulated week each
 *     (exact tie: random). Win and the territory is yours; lose and nothing
 *     else happens.
 * A team with no territories is eliminated and its players leave the game.
 * The last team standing wins.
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
 * is no cost to losing, so it is pure expected value). Steals take the
 * player worth the most to it, inflated when taking him also weakens a
 * leader or a neighbour.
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

const HOLD_TURNS = 3; // a held region pays roughly this many turns
const PROGRESS = 1.2;
const PER_TERRITORY = 0.35;
const ATTACK_RATE = 0.35; // chance a bordering enemy picks this territory

type Beat = (a: number, b: number) => number;

function beatTable(rosters: Record<number, string[]>): Beat {
  const cache = new Map<string, number>();
  return (a, b) => {
    const k = `${a}:${b}`;
    let v = cache.get(k);
    if (v === undefined) {
      v = beatProb(rosters[a] ?? [], rosters[b] ?? []);
      cache.set(k, v);
    }
    return v;
  };
}

/** Chance a territory survives until its owner's next turn. */
function holdChance(owner: Map<string, number>, t: string, team: number, beat: Beat) {
  const enemies = new Set<number>();
  for (const n of near(t)) {
    const o = owner.get(n);
    if (o !== undefined && o !== team) enemies.add(o);
  }
  let hold = 1;
  for (const o of enemies) hold *= 1 - ATTACK_RATE * beat(o, team);
  return hold;
}

/** A team's board value in steal units. */
export function boardValue(owner: Map<string, number>, team: number, beat: Beat) {
  let v = 0;
  let any = false;
  for (const r of RISK_REGIONS) {
    const mine = r.teams.filter((t) => owner.get(t) === team);
    if (!mine.length) continue;
    any = true;
    const holds = mine.map((t) => holdChance(owner, t, team, beat));
    const avgHold = holds.reduce((s, h) => s + h, 0) / holds.length;
    const S = REGION_VALUE.get(r.id) ?? 1;
    if (mine.length === r.teams.length) {
      // Whole region: pays every turn it survives.
      v += S * HOLD_TURNS * holds.reduce((p, h) => p * h, 1) ** 0.5;
    } else {
      v += S * PROGRESS * (mine.length / r.teams.length) ** 2 * avgHold;
    }
    v += PER_TERRITORY * holds.reduce((s, h) => s + h, 0);
  }
  return any ? v : -4; // elimination is the worst outcome
}

function bordering(owner: Map<string, number>, a: number, b: number) {
  for (const t of ALL) {
    if (owner.get(t) !== a) continue;
    if (near(t).some((n) => owner.get(n) === b)) return true;
  }
  return false;
}

/** How much a team cares about each rival's strength (leaders and neighbours count more). */
function rivalWeights(owner: Map<string, number>, team: number, teams: number[], beat: Beat) {
  const vals = new Map(teams.map((t) => [t, Math.max(0, boardValue(owner, t, beat))]));
  const top = Math.max(1e-6, ...teams.filter((t) => t !== team).map((t) => vals.get(t) ?? 0));
  const w = new Map<number, number>();
  for (const o of teams) {
    if (o === team) continue;
    w.set(o, 0.2 + 0.45 * ((vals.get(o) ?? 0) / top) + (bordering(owner, team, o) ? 0.15 : 0));
  }
  return w;
}

function utility(owner: Map<string, number>, team: number, teams: number[], weights: Map<number, number>, beat: Beat) {
  let u = boardValue(owner, team, beat);
  for (const o of teams) if (o !== team) u -= (weights.get(o) ?? 0) * Math.max(-4, boardValue(owner, o, beat));
  return u;
}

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
  const beat = beatTable(s.rosters);
  const weights = rivalWeights(owner, team, teams, beat);
  const base = utility(owner, team, teams, weights, beat);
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
    const gain = utility(owner, team, teams, weights, beat) - base;
    const completes = region ? region.teams.every((t) => owner.get(t) === team) && !heldBefore.has(region.id) : false;
    const mineNow = region ? region.teams.filter((t) => owner.get(t) === team).length : 0;
    const defLeft = ALL.filter((t) => owner.get(t) === defender).length;
    owner.set(target, defender);
    const notes: string[] = [];
    if (completes && region) notes.push(`completes ${region.name} (steal ${REGION_VALUE.get(region.id)})`);
    else if (region && mineNow > 1) notes.push(`${mineNow} of ${region.teams.length} in ${region.name}`);
    if (defHeld && region) notes.push(`breaks ${defender === USER_TEAM ? 'your' : `AI ${defender}'s`} ${region.name}`);
    if (defLeft === 0) notes.push(`eliminates ${defender === USER_TEAM ? 'you' : warTeamName(defender)}`);
    const noise = r ? Math.exp(0.12 * (r() * 2 - 1)) : 1;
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

export function stealOptions(s: WarState, team: number): StealOption[] {
  const owner = ownerMap(s);
  const teams = alive(s);
  const beat = beatTable(s.rosters);
  const weights = rivalWeights(owner, team, teams, beat);
  const out: StealOption[] = [];
  for (const v of teams) {
    if (v === team) continue;
    const ros = s.rosters[v] ?? [];
    if (ros.length <= 1) continue;
    const w = weights.get(v) ?? 0;
    const adj = bordering(owner, team, v);
    for (const id of ros) {
      const m = moments(pl(id)).m;
      out.push({
        id,
        from: v,
        value: m * (1 + w),
        why: `${pl(id).name} (${m.toFixed(1)}) from ${objName(v)}${
          w >= 0.55 ? ', a leader' : adj ? ', a neighbour' : ''
        }`,
      });
    }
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
    const r = rng((next.seed ^ ((next.round + 1) * 40503)) >>> 0);
    next.round += 1;
    next.order = shuffle(left, r);
    next.turn = 0;
  }
  const team = next.order[next.turn];
  const owner = ownerMap(next);
  const steals = stealsFor(owner, team);
  next.stealsLeft = steals;
  next.battle = null;
  next.stage = steals > 0 && stealOptions(next, team).length ? 'steal' : 'attack';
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
  if (Number.isNaN(from) || from === team || (s.rosters[from] ?? []).length <= 1) return s;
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
  if (left > 0 && stealOptions(next, team).length) return next;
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
  let rosters = s.rosters;
  if (attackerWon && !Object.values(owner).includes(opt.defender)) {
    eliminated.push(opt.defender);
    rosters = { ...rosters, [opt.defender]: [] };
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
    const pick = stealOptions(s, team)[0];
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
