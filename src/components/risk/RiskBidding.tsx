import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RiskPlayer } from '../../data/riskPlayers';
import { REGION_OF, REGION_VALUE, TEAM_COUNT, USER_TEAM, seat } from '../../risk/engine';
import {
  fieldChances,
  openTerritories,
  ownersAfter,
  type BiddingState,
  planBids,
  resolveRound,
  type Allocation,
  type BidRound,
} from '../../risk/bidding';
import { apiUrl } from '../../services/apiBase';
import { RiskBoardMap } from './RiskBoardMap';

/**
 * The bidding phase: every open territory goes to the highest simulated
 * score. You place your 9 players, the AIs place theirs in secret, then the
 * scores come in live, territory by territory. Unbid territories roll into
 * another round until the board is full.
 */

const logoUrl = (abbr: string) => apiUrl(`/api/img/logo/${abbr.toLowerCase()}`);
const fmt = (n: number) => n.toFixed(1);
const teamName = (t: number) => (t === USER_TEAM ? 'You' : `AI ${t}`);
const roundSeed = (seed: number, round: number) => (seed ^ (0x9e3779b1 * (round + 1))) >>> 0;
const SUFFIX = /^(jr\.?|sr\.?|ii|iii|iv|v)$/i;
const shortName = (p: RiskPlayer) => {
  if (p.pos === 'DEF') return `${p.team} D`;
  const parts = p.name.split(' ');
  while (parts.length > 1 && SUFFIX.test(parts[parts.length - 1])) parts.pop();
  return parts[parts.length - 1];
};
const PLAYER_MS = 160;
const WINNER_MS = 900;

type RevealEvent = { kind: 'player'; terr: string; team: number; id: string } | { kind: 'winner'; terr: string };

function revealEvents(round: BidRound, rosterOf: (t: number) => RiskPlayer[]) {
  const events: RevealEvent[] = [];
  for (const terr of round.open) {
    // Each bidder's players on this territory, weakest first, taken in turns
    // so the totals race each other.
    const stacks: Array<{ team: number; ids: string[] }> = [];
    for (let team = 0; team < TEAM_COUNT; team += 1) {
      const alloc = round.bids[team] ?? {};
      const ids = rosterOf(team)
        .filter((p) => alloc[p.id] === terr)
        .sort((a, b) => a.avg - b.avg)
        .map((p) => p.id);
      if (ids.length) stacks.push({ team, ids });
    }
    const longest = Math.max(0, ...stacks.map((s) => s.ids.length));
    for (let i = 0; i < longest; i += 1) {
      for (const s of stacks) if (i < s.ids.length) events.push({ kind: 'player', terr, team: s.team, id: s.ids[i] });
    }
    events.push({ kind: 'winner', terr });
  }
  return events;
}

export function RiskBidding({
  seed,
  draftOwner,
  rosters,
  bidding,
  setBidding,
}: {
  seed: number;
  draftOwner: Map<string, number>;
  rosters: RiskPlayer[][];
  bidding: BiddingState;
  setBidding: (next: BiddingState) => void;
}) {
  const rosterOf = useCallback((t: number) => rosters[t] ?? [], [rosters]);
  const owner = useMemo(() => ownersAfter(draftOwner, bidding), [draftOwner, bidding]);
  const revealing = bidding.rounds.length > bidding.revealed ? bidding.rounds[bidding.revealed] : null;

  if (revealing) {
    return (
      <Reveal
        key={bidding.revealed}
        onDone={() => setBidding({ ...bidding, revealed: bidding.revealed + 1 })}
        owner={owner}
        round={revealing}
        roundNo={bidding.revealed + 1}
        rosterOf={rosterOf}
        moreToCome={
          openTerritories(ownersAfter(draftOwner, { ...bidding, revealed: bidding.revealed + 1 })).length > 0
        }
      />
    );
  }
  return (
    <BidForm
      key={bidding.rounds.length}
      onLock={(round) => setBidding({ ...bidding, rounds: [...bidding.rounds, round] })}
      owner={owner}
      roundNo={bidding.rounds.length + 1}
      rosterOf={rosterOf}
      seed={roundSeed(seed, bidding.rounds.length)}
    />
  );
}

/* ------------------------------------------------------------ bidding --- */

function BidForm({
  owner,
  rosterOf,
  seed,
  roundNo,
  onLock,
}: {
  owner: Map<string, number>;
  rosterOf: (t: number) => RiskPlayer[];
  seed: number;
  roundNo: number;
  onLock: (round: BidRound) => void;
}) {
  const open = useMemo(() => openTerritories(owner), [owner]);
  const mine = useMemo(() => seat(rosterOf(USER_TEAM)).seated, [rosterOf]);
  const [alloc, setAlloc] = useState<Allocation>({});
  const [plan, setPlan] = useState<ReturnType<typeof planBids> | null>(null);

  // The AIs make up their minds as the round opens (they never see yours).
  useEffect(() => {
    const id = window.setTimeout(() => setPlan(planBids(owner, open, rosterOf, seed)), 30);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed]);

  const placed = mine.filter((s) => alloc[s.player.id]).length;
  const chances = useMemo(
    () => (plan ? fieldChances(USER_TEAM, alloc, open, plan.field, rosterOf) : null),
    [plan, alloc, open, rosterOf],
  );
  const stackOf = (t: string) => mine.filter((s) => alloc[s.player.id] === t).map((s) => s.player);

  const assign = (id: string, t: string) => setAlloc((a) => ({ ...a, [id]: t }));
  const restHere = (t: string) =>
    setAlloc((a) => {
      const next = { ...a };
      for (const s of mine) if (!next[s.player.id]) next[s.player.id] = t;
      return next;
    });

  const lock = () => {
    if (!plan || placed < mine.length) return;
    const bids = new Map(plan.bids);
    bids.set(USER_TEAM, alloc);
    const { scores, winners } = resolveRound(open, bids, rosterOf, seed);
    onLock({ seed, open, bids: Object.fromEntries(bids), scores, winners });
  };

  const worthRank = plan
    ? [...open].sort((a, b) => plan.worth[USER_TEAM][open.indexOf(b)] - plan.worth[USER_TEAM][open.indexOf(a)])
    : open;

  return (
    <div className="risk-bid__layout">
      <div className="risk-bid__main">
        <section className="risk-draft__panel">
          <div className="risk-draft__panel-head">
            <h2 className="risk-section__title">
              Bidding round {roundNo}: {open.length} open {open.length === 1 ? 'territory' : 'territories'}
            </h2>
            <span className="risk-draft__filters">
              <button
                className="risk-chip"
                disabled={!plan}
                onClick={() => plan && setAlloc({ ...plan.suggestion })}
                type="button"
              >
                Use AI suggestion
              </button>
              <button className="risk-chip" onClick={() => setAlloc({})} type="button">
                Clear
              </button>
            </span>
          </div>
          <p className="risk-page__hint">
            Send each player to one territory. Bids are secret; when you lock in, every player scores one simulated
            week and the highest total on each territory takes it. Win chance is against the bids the AIs expect,
            not their real ones.
          </p>
          <div className="risk-bid__terrs">
            {worthRank.map((t) => {
              const stack = stackOf(t);
              const chance = chances?.[t] ?? 0;
              return (
                <div className={`risk-bid__terr${stack.length ? ' risk-bid__terr--mine' : ''}`} key={t}>
                  <div className="risk-bid__terr-head">
                    <img alt="" height={22} src={logoUrl(t)} width={22} />
                    <span className="risk-bid__abbr">{t}</span>
                    <span className="risk-bid__region">
                      {REGION_OF.get(t)?.name} (steal {REGION_VALUE.get(REGION_OF.get(t)?.id ?? '')})
                    </span>
                  </div>
                  <div className="risk-bid__terr-stats">
                    <span>
                      {stack.length} {stack.length === 1 ? 'player' : 'players'}, {fmt(stack.reduce((s, p) => s + p.avg, 0))}{' '}
                      expected
                    </span>
                    <span className="risk-bid__chance">{plan ? `${Math.round(chance * 100)}% to win` : '...'}</span>
                  </div>
                  <button
                    className="risk-chip risk-chip--small"
                    disabled={placed === mine.length}
                    onClick={() => restHere(t)}
                    type="button"
                  >
                    Rest here
                  </button>
                </div>
              );
            })}
          </div>
        </section>
        <section className="risk-draft__panel">
          <h2 className="risk-section__title">Your players</h2>
          <ul className="risk-bid__players">
            {mine.map(({ slot, player }) => (
              <li key={player.id}>
                <span className="risk-team__slot">{slot}</span>
                <span className="risk-bid__pname">
                  {player.name} <span className="risk-team__avg">{fmt(player.avg)}</span>
                </span>
                <span className="risk-bid__choices">
                  {open.map((t) => (
                    <button
                      aria-pressed={alloc[player.id] === t}
                      className="risk-chip risk-chip--small"
                      key={t}
                      onClick={() => assign(player.id, t)}
                      type="button"
                    >
                      {t}
                    </button>
                  ))}
                </span>
              </li>
            ))}
          </ul>
          <div className="risk-bid__lock">
            <span>
              {placed} of {mine.length} placed
              {!plan ? ', the AIs are still deciding' : ''}
            </span>
            <button
              className="risk-chip risk-chip--cta"
              disabled={!plan || placed < mine.length}
              onClick={lock}
              type="button"
            >
              Lock in bids
            </button>
          </div>
        </section>
      </div>
      <aside className="risk-draft__side">
        <figure className="risk-map">
          <RiskBoardMap
            look={(abbr) => {
              const o = owner.get(abbr);
              if (o === undefined) {
                const n = stackOf(abbr).length;
                return n ? { className: 'risk-terr--open risk-terr--hot', badge: `${n}`, badgeMine: true } : { className: 'risk-terr--open' };
              }
              return {
                className: o === USER_TEAM ? 'risk-terr--hot' : 'risk-terr--taken',
                badge: o === USER_TEAM ? 'YOU' : String(o),
                badgeMine: o === USER_TEAM,
                dim: true,
              };
            }}
            regionValue={(id) => REGION_VALUE.get(id) ?? 1}
          />
          <figcaption className="risk-map__legend">
            <span>Lit territories are open. A number on an open territory is how many of your players you sent.</span>
          </figcaption>
        </figure>
      </aside>
    </div>
  );
}

/* ------------------------------------------------------------- reveal --- */

function Reveal({
  round,
  roundNo,
  owner,
  rosterOf,
  moreToCome,
  onDone,
}: {
  round: BidRound;
  roundNo: number;
  owner: Map<string, number>;
  rosterOf: (t: number) => RiskPlayer[];
  moreToCome: boolean;
  onDone: () => void;
}) {
  const events = useMemo(() => revealEvents(round, rosterOf), [round, rosterOf]);
  const [step, setStep] = useState(0);
  const finished = step >= events.length;

  useEffect(() => {
    if (finished) return;
    const e = events[step];
    const id = window.setTimeout(() => setStep((s) => s + 1), e.kind === 'winner' ? WINNER_MS : PLAYER_MS);
    return () => window.clearTimeout(id);
  }, [step, events, finished]);

  const shown = events.slice(0, step);
  const decided = new Set(shown.filter((e) => e.kind === 'winner').map((e) => e.terr));
  const current = finished ? null : events[step].terr;
  const byId = useMemo(() => {
    const m = new Map<string, RiskPlayer>();
    for (let t = 0; t < TEAM_COUNT; t += 1) for (const p of rosterOf(t)) m.set(p.id, p);
    return m;
  }, [rosterOf]);

  // Running totals per territory and team, from what has been shown.
  const live = new Map<string, Map<number, { total: number; players: RiskPlayer[] }>>();
  for (const e of shown) {
    if (e.kind !== 'player') continue;
    const m = live.get(e.terr) ?? new Map();
    const row = m.get(e.team) ?? { total: 0, players: [] };
    row.total += round.scores[e.id] ?? 0;
    row.players.push(byId.get(e.id) as RiskPlayer);
    m.set(e.team, row);
    live.set(e.terr, m);
  }

  const mapOwner = new Map(owner);
  for (const t of decided) {
    const w = round.winners[t];
    if (w !== null && w !== undefined) mapOwner.set(t, w);
  }
  const yourWins = round.open.filter((t) => decided.has(t) && round.winners[t] === USER_TEAM);
  const unbid = round.open.filter((t) => round.winners[t] === null);

  return (
    <div className="risk-bid__layout">
      <div className="risk-bid__main">
        <section className="risk-draft__panel">
          <div className="risk-draft__panel-head">
            <h2 className="risk-section__title">Bidding round {roundNo}: the reveal</h2>
            <span className="risk-draft__filters">
              {!finished ? (
                <button className="risk-chip" onClick={() => setStep(events.length)} type="button">
                  Skip to the end
                </button>
              ) : (
                <button className="risk-chip risk-chip--cta" onClick={onDone} type="button">
                  {moreToCome ? 'Next bidding round' : 'See the final board'}
                </button>
              )}
            </span>
          </div>
          {finished ? (
            <p className="risk-page__hint">
              You won {yourWins.length ? yourWins.join(', ') : 'nothing'} this round.
              {unbid.length ? ` Nobody bid on ${unbid.join(', ')}, so ${unbid.length === 1 ? 'it goes' : 'they go'} to another round.` : ''}
            </p>
          ) : null}
          <div className="risk-bid__reveal">
            {round.open.map((t) => {
              const rows = [...(live.get(t) ?? new Map()).entries()].sort((a, b) => b[1].total - a[1].total);
              const top = Math.max(1, ...rows.map(([, r]) => r.total));
              const done = decided.has(t);
              const w = round.winners[t];
              return (
                <div
                  className={`risk-bid__card${t === current ? ' risk-bid__card--live' : ''}${
                    done && w === USER_TEAM ? ' risk-bid__card--yours' : ''
                  }`}
                  key={t}
                >
                  <div className="risk-bid__terr-head">
                    <img alt="" height={22} src={logoUrl(t)} width={22} />
                    <span className="risk-bid__abbr">{t}</span>
                    <span className="risk-bid__region">{REGION_OF.get(t)?.name}</span>
                    <span className="risk-bid__result">
                      {done ? (w === null ? 'No bids' : `${teamName(w)} ${w === USER_TEAM ? 'win' : 'wins'}`) : t === current ? 'Scoring' : ''}
                    </span>
                  </div>
                  {rows.length ? (
                    <ul className="risk-bid__rows">
                      {rows.map(([team, r]) => (
                        <li
                          className={`${team === USER_TEAM ? 'risk-bid__row--you' : ''}${
                            done && team === w ? ' risk-bid__row--won' : ''
                          }`}
                          key={team}
                        >
                          <span className="risk-bid__team">{teamName(team)}</span>
                          <span className="risk-bid__bar">
                            <span style={{ width: `${(100 * r.total) / top}%` }} />
                          </span>
                          <span className="risk-bid__total">{fmt(r.total)}</span>
                          <span className="risk-bid__who">
                            {r.players
                              .map((p: RiskPlayer) => `${shortName(p)} ${fmt(round.scores[p.id] ?? 0)}`)
                              .join(', ')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="risk-page__hint">{done ? 'Nobody bid. Back in the pot.' : 'Waiting'}</p>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
      <aside className="risk-draft__side">
        <figure className="risk-map">
          <RiskBoardMap
            look={(abbr) => {
              const o = mapOwner.get(abbr);
              if (o === undefined) return { className: round.open.includes(abbr) ? 'risk-terr--open' : '' };
              return {
                className: o === USER_TEAM ? 'risk-terr--hot' : 'risk-terr--taken',
                badge: o === USER_TEAM ? 'YOU' : String(o),
                badgeMine: o === USER_TEAM,
                dim: !round.open.includes(abbr),
              };
            }}
            regionValue={(id) => REGION_VALUE.get(id) ?? 1}
          />
        </figure>
      </aside>
    </div>
  );
}
