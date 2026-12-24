/**
 * Self-play tuning for the Fantasy Risk war AI.
 *
 *   npx tsx scripts/risk/tune_war_ai.ts [generations] [gamesPerGeneration] [headToHeadGames]
 *
 * 1. Builds starting boards the way the game does (AI player draft, AI
 *    territory draft, AI bidding) from fixed seeds, cached in
 *    .tmp-tests/risk-boards.json.
 * 2. Each generation, 16 weight sets play all-AI wars: every game seats 12 of
 *    them at random, so draft luck averages out. A set is ranked by its win
 *    rate (finishing place only breaks ties: ranking on place rewarded sets
 *    that survive long but rarely win, and they lost head to head).
 * 3. The best 6 survive, the rest are mutations of the survivors.
 * 4. The final best set plays the current DEFAULT_AI head to head (6 seats
 *    each, seats alternated) and the script prints its win rate with a 95%
 *    interval and the weights. Adopt it only if the interval clears 50%.
 *
 * Games run in parallel: one worker process per spare CPU core, each a copy
 * of this script started with --worker.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  aiPlayerPick,
  aiTerritoryPick,
  draftDone,
  newPlayerDraft,
  newTerritoryDraft,
  onClock,
  rosters,
  rng,
  territoryDone,
  territoryOnClock,
} from '../../src/risk/engine';
import { openTerritories, planBids, resolveRound } from '../../src/risk/bidding';
import { DEFAULT_AI, aiStep, newWar, type AiParams, type WarState } from '../../src/risk/war';
import type { RiskPlayer } from '../../src/data/riskPlayers';

const BOARDS = 24;
const CACHE = '.tmp-tests/risk-boards.json';
const MAX_ROUNDS = 300;

interface Board {
  owner: Array<[string, number]>;
  rosters: RiskPlayer[][];
}

interface Job {
  board: number;
  ai: AiParams[];
  seed: number;
}

interface Result {
  place: number[]; // team -> finishing place (1 = winner; teams alive at the round cap share 1)
  rounds: number;
  clearAt: number; // first round from which the winner always led in territories
}

function buildBoard(seed: number): Board {
  const pd = newPlayerDraft(seed);
  while (!draftDone(pd)) {
    const team = onClock(pd);
    pd.picks.push({ pick: pd.picks.length, team, id: aiPlayerPick(pd, team).id });
  }
  const ros = rosters(pd);
  const td = newTerritoryDraft(seed);
  while (!territoryDone(td)) {
    const team = territoryOnClock(td);
    td.picks.push({ pick: td.picks.length, team, abbr: aiTerritoryPick(td, team).abbr });
  }
  const owner = new Map(td.picks.map((p) => [p.abbr, p.team]));
  for (let k = 0; openTerritories(owner).length && k < 10; k += 1) {
    const open = openTerritories(owner);
    const plan = planBids(owner, open, (t) => ros[t], seed * 7 + k);
    plan.bids.set(0, plan.suggestion);
    const res = resolveRound(open, plan.bids, (t) => ros[t], seed * 7 + k);
    for (const [t, w] of Object.entries(res.winners)) if (w !== null) owner.set(t, w);
  }
  return { owner: [...owner.entries()], rosters: ros };
}

function boards(): Board[] {
  if (existsSync(CACHE)) {
    const b = JSON.parse(readFileSync(CACHE, 'utf8')) as Board[];
    if (b.length >= BOARDS) return b;
  }
  const out: Board[] = [];
  for (let i = 0; i < BOARDS; i += 1) {
    out.push(buildBoard(1000 + i));
    process.stdout.write(`board ${i + 1}/${BOARDS}\r`);
  }
  mkdirSync('.tmp-tests', { recursive: true });
  writeFileSync(CACHE, JSON.stringify(out));
  console.log('');
  return out;
}

function play(board: Board, ai: AiParams[], seed: number): Result {
  let s: WarState = newWar(seed, new Map(board.owner), board.rosters);
  s = { ...s, ai: Object.fromEntries(ai.map((p, t) => [t, p])) };
  const leaderByRound: number[][] = [];
  let lastRound = 0;
  while (s.stage !== 'over' && s.round < MAX_ROUNDS) {
    if (s.round !== lastRound) {
      lastRound = s.round;
      const counts = new Map<number, number>();
      for (const o of Object.values(s.owner)) counts.set(o, (counts.get(o) ?? 0) + 1);
      const top = Math.max(...counts.values());
      leaderByRound.push([...counts.entries()].filter(([, c]) => c === top).map(([t]) => t));
    }
    s = aiStep(s);
  }
  const place = Array(ai.length).fill(1);
  s.eliminated.forEach((t, i) => {
    place[t] = ai.length - i;
  });
  const w = s.winner ?? -1;
  let clearAt = leaderByRound.length;
  for (let r = leaderByRound.length - 1; r >= 0; r -= 1) {
    if (leaderByRound[r].length === 1 && leaderByRound[r][0] === w) clearAt = r + 1;
    else break;
  }
  return { place, rounds: s.round, clearAt };
}

/* ------------------------------------------------------ parent side ---- */

class Pool {
  private workers: ChildProcess[] = [];
  private idle: ChildProcess[] = [];
  private queue: Array<{ id: number; job: Job }> = [];
  private waiting = new Map<number, (r: Result) => void>();
  private next = 0;

  constructor(n: number) {
    const self = fileURLToPath(import.meta.url);
    for (let i = 0; i < n; i += 1) {
      const w = fork(self, ['--worker'], { execArgv: process.execArgv });
      w.on('message', (m: { id: number; res: Result }) => {
        this.waiting.get(m.id)?.(m.res);
        this.waiting.delete(m.id);
        this.idle.push(w);
        this.pump();
      });
      this.workers.push(w);
      this.idle.push(w);
    }
  }

  run(job: Job) {
    const id = this.next++;
    return new Promise<Result>((resolve) => {
      this.waiting.set(id, resolve);
      this.queue.push({ id, job });
      this.pump();
    });
  }

  private pump() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop() as ChildProcess;
      w.send(this.queue.shift() as { id: number; job: Job });
    }
  }

  close() {
    for (const w of this.workers) w.kill();
  }
}

const KEYS = Object.keys(DEFAULT_AI) as Array<keyof AiParams>;

function mutate(p: AiParams, r: () => number): AiParams {
  const out = { ...p };
  for (const k of KEYS) {
    const g = Math.sqrt(-2 * Math.log(Math.max(r(), 1e-9))) * Math.cos(2 * Math.PI * r());
    out[k] = p[k] * Math.exp(0.35 * g);
    if (p[k] === 0 && r() < 0.3) out[k] = 0.05 * r();
  }
  out.attackRate = Math.min(0.9, Math.max(0.05, out.attackRate));
  out.noise = Math.min(0.5, out.noise);
  return out;
}

const fmtP = (p: AiParams) => KEYS.map((k) => `${k} ${p[k].toFixed(3)}`).join(', ');

async function main() {
  const GENS = Number(process.argv[2] ?? 5);
  const GAMES = Number(process.argv[3] ?? 300);
  const H2H = Number(process.argv[4] ?? 1000);
  const B = boards();
  const cores = Math.max(1, availableParallelism() - 1);
  const pool = new Pool(cores);
  console.log(`${cores} worker processes`);
  const r = rng(424242);
  let pop: AiParams[] = [DEFAULT_AI, ...Array.from({ length: 15 }, () => mutate(DEFAULT_AI, r))];
  let gameSeed = 1;
  const allRounds: number[] = [];
  const allClear: number[] = [];
  let capped = 0;
  for (let g = 0; g < GENS; g += 1) {
    const score = pop.map(() => ({ pts: 0, n: 0, wins: 0 }));
    const t0 = Date.now();
    const games = Array.from({ length: GAMES }, (_, k) => {
      const seats = [...pop.keys()].sort(() => r() - 0.5).slice(0, 12);
      return { seats, job: { board: k % B.length, ai: seats.map((i) => pop[i]), seed: gameSeed++ } };
    });
    const results = await Promise.all(games.map((x) => pool.run(x.job)));
    results.forEach((res, k) => {
      allRounds.push(res.rounds);
      allClear.push(res.clearAt);
      if (res.rounds >= MAX_ROUNDS) capped += 1;
      games[k].seats.forEach((i, team) => {
        score[i].pts += (12 - res.place[team]) / 11;
        score[i].n += 1;
        if (res.place[team] === 1) score[i].wins += 1;
      });
    });
    const ranked = pop
      .map((p, i) => ({ p, i, avg: score[i].pts / Math.max(1, score[i].n), win: score[i].wins / Math.max(1, score[i].n) }))
      .sort((a, b) => b.win + 0.05 * b.avg - (a.win + 0.05 * a.avg));
    console.log(`\nGeneration ${g + 1} (${((Date.now() - t0) / 1000).toFixed(0)}s, ${GAMES} games)`);
    for (const x of ranked.slice(0, 6)) {
      console.log(`  #${x.i}${x.p === DEFAULT_AI ? ' (default)' : ''}: place score ${x.avg.toFixed(3)}, win ${(100 * x.win).toFixed(1)}%`);
    }
    const keep = ranked.slice(0, 6).map((x) => x.p);
    pop = [...keep, ...Array.from({ length: 10 }, (_, j) => mutate(keep[j % keep.length], r))];
    if (!pop.includes(DEFAULT_AI)) pop[pop.length - 1] = DEFAULT_AI; // keep the yardstick in every generation
  }
  const best = pop[0] === DEFAULT_AI ? pop[1] : pop[0];
  // Head to head: 6 seats best, 6 default, seats alternated.
  const t0 = Date.now();
  const h2h = Array.from({ length: H2H }, (_, k) => {
    const flip = k % 2 === 0;
    const ai = Array.from({ length: 12 }, (_, t) => ((t % 2 === 0) === flip ? best : DEFAULT_AI));
    return { ai, job: { board: k % B.length, ai, seed: 900000 + k } };
  });
  const hres = await Promise.all(h2h.map((x) => pool.run(x.job)));
  pool.close();
  let bestWins = 0;
  let decided = 0;
  hres.forEach((res, k) => {
    const winners = res.place.map((p, t) => (p === 1 ? t : -1)).filter((t) => t >= 0);
    if (winners.length !== 1) return; // hit the round cap: no single winner
    decided += 1;
    if (h2h[k].ai[winners[0]] === best) bestWins += 1;
  });
  const p = bestWins / Math.max(1, decided);
  const ci = 1.96 * Math.sqrt((p * (1 - p)) / Math.max(1, decided));
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  console.log(
    `\nHead to head (${((Date.now() - t0) / 1000).toFixed(0)}s): best wins ${(100 * p).toFixed(1)}% +/- ${(100 * ci).toFixed(1)} of ${decided} decided games (even is 50%)`,
  );
  console.log(`Best weights: ${fmtP(best)}`);
  console.log(`Default:      ${fmtP(DEFAULT_AI)}`);
  console.log(
    `Game length: ${mean(allRounds).toFixed(1)} rounds on average (${capped} of ${allRounds.length} hit the ${MAX_ROUNDS}-round cap); winner already clear (led in territories from then on) at round ${mean(allClear).toFixed(1)}`,
  );
  writeFileSync('.tmp-tests/risk-best-ai.json', JSON.stringify({ best, p, ci, decided }, null, 2));
}

/* ------------------------------------------------------------ start ---- */

if (process.argv.includes('--worker')) {
  const B = boards();
  process.on('message', (msg: { id: number; job: Job }) => {
    const res = play(B[msg.job.board], msg.job.ai, msg.job.seed);
    process.send?.({ id: msg.id, res });
  });
} else {
  void main();
}
