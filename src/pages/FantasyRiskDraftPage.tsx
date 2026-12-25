import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { RiskBidding } from '../components/risk/RiskBidding';
import { RiskWar } from '../components/risk/RiskWar';
import { biddingDone, ownersAfter, type BiddingState } from '../risk/bidding';
import { newWar, type WarState } from '../risk/war';
import { ownerLook, regionHolders } from '../risk/colors';
import { RiskBoardMap } from '../components/risk/RiskBoardMap';
import { RISK_PLAYERS, RISK_SEASON, type RiskPlayer, type RiskPos } from '../data/riskPlayers';
import { RISK_REGIONS } from '../data/riskMap';
import {
  REGION_OF,
  REGION_VALUE,
  ROUNDS,
  SLOTS,
  TEAM_COUNT,
  TERRITORIES_EACH,
  USER_TEAM,
  aiPlayerPick,
  aiTerritoryPick,
  draftDone,
  newPlayerDraft,
  newTerritoryDraft,
  onClock,
  openPositions,
  regionsHeld,
  rng,
  rosters,
  seat,
  simulateWeek,
  teamRange,
  territoryDone,
  territoryOnClock,
  vorp,
  type PlayerDraftState,
  type TerritoryDraftState,
} from '../risk/engine';
import { apiUrl } from '../services/apiBase';
import './FantasyRiskPage.css';
import './FantasyRiskDraftPage.css';

/**
 * Fantasy Risk, the drafts: you against 11 AI managers.
 *
 * 1. A snake draft of 9 starters each (QB, 2 RB, 2 WR, TE, FLEX, K, DEF),
 *    in a random order. A player is worth his average PPR this season.
 * 2. A second snake draft, in a new random order, of 2 territories each.
 *    24 of the 32 are taken; 8 stay neutral.
 * 3. Bidding for the open territories: every manager secretly sends his 9
 *    players to open territories, each player scores a simulated week, and
 *    the highest total takes each one. Unbid territories go to another round.
 * 4. The result: every team's lineup, territories and regions.
 *
 * The whole draft lives in this browser (localStorage) so a refresh keeps it.
 */

const STORE = 'og.risk.draft.v1';
const AI_DELAY_MS = 260;

interface Saved {
  seed: number;
  players: PlayerDraftState;
  territories: TerritoryDraftState | null;
  bidding?: BiddingState;
  war?: WarState;
}

const teamName = (t: number) => (t === USER_TEAM ? 'You' : `AI ${t}`);
const logoUrl = (abbr: string) => apiUrl(`/api/img/logo/${abbr.toLowerCase()}`);
const fmt = (n: number) => n.toFixed(1);
const NO_BIDS: BiddingState = { rounds: [], revealed: 0 };
const POS_FILTERS: Array<RiskPos | 'ALL'> = ['ALL', 'QB', 'RB', 'WR', 'TE', 'K', 'DEF'];

function fresh(): Saved {
  const seed = Math.floor(Math.random() * 2 ** 31);
  return { seed, players: newPlayerDraft(seed), territories: null };
}

function load(): Saved {
  try {
    const raw = window.localStorage.getItem(STORE);
    if (raw) {
      const saved = JSON.parse(raw) as Saved;
      // A war started under older rules (steals, or rosters of 8 to 10)
      // cannot continue under 9-man trade challenges: drop it and keep the
      // board, so "Start the war" begins again from the same draft.
      if (
        saved.war &&
        (!('tradesLeft' in saved.war) || Object.values(saved.war.rosters).some((r) => r.length !== 9))
      ) {
        delete saved.war;
      }
      return saved;
    }
  } catch {
    // fall through to a new draft
  }
  return fresh();
}

export function FantasyRiskDraftPage() {
  const [saved, setSaved] = useState<Saved>(load);
  const [posFilter, setPosFilter] = useState<RiskPos | 'ALL'>('ALL');
  const [paused, setPaused] = useState(false);
  const [week, setWeek] = useState<number[] | null>(null);

  useEffect(() => {
    window.localStorage.setItem(STORE, JSON.stringify(saved));
  }, [saved]);

  const { players: pd, territories: td } = saved;
  const bidding: BiddingState = saved.bidding ?? NO_BIDS;
  const draftOwner = useMemo(() => new Map((td?.picks ?? []).map((p) => [p.abbr, p.team])), [td]);
  const phase: 'players' | 'territories' | 'bidding' | 'done' | 'war' = !draftDone(pd)
    ? 'players'
    : !td || !territoryDone(td)
      ? 'territories'
      : !biddingDone(draftOwner, bidding)
        ? 'bidding'
        : saved.war
          ? 'war'
          : 'done';

  // Start the territory draft as soon as the player draft ends.
  useEffect(() => {
    if (draftDone(pd) && !td) setSaved((s) => ({ ...s, territories: newTerritoryDraft(s.seed) }));
  }, [pd, td]);

  // AI picks run themselves, one at a time, until it is your turn.
  useEffect(() => {
    if (paused) return;
    let timer: number | undefined;
    if (phase === 'players' && onClock(pd) !== USER_TEAM) {
      timer = window.setTimeout(() => {
        setSaved((s) => {
          if (draftDone(s.players)) return s;
          const team = onClock(s.players);
          if (team === USER_TEAM) return s;
          const pick = aiPlayerPick(s.players, team);
          return {
            ...s,
            players: {
              ...s.players,
              picks: [...s.players.picks, { pick: s.players.picks.length, team, id: pick.id, why: pick.why }],
            },
          };
        });
      }, AI_DELAY_MS);
    } else if (phase === 'territories' && td && territoryOnClock(td) !== USER_TEAM) {
      timer = window.setTimeout(() => {
        setSaved((s) => {
          const t = s.territories;
          if (!t || territoryDone(t)) return s;
          const team = territoryOnClock(t);
          if (team === USER_TEAM) return s;
          const pick = aiTerritoryPick(t, team);
          return {
            ...s,
            territories: {
              ...t,
              picks: [...t.picks, { pick: t.picks.length, team, abbr: pick.abbr, why: pick.why }],
            },
          };
        });
      }, AI_DELAY_MS * 2);
    }
    return () => window.clearTimeout(timer);
  }, [phase, pd, td, paused]);

  const teams = useMemo(() => rosters(pd), [pd]);
  const taken = useMemo(() => new Set(pd.picks.map((p) => p.id)), [pd]);
  const userOpen = useMemo(() => openPositions(teams[USER_TEAM]), [teams]);
  const owner = useMemo(() => ownersAfter(draftOwner, bidding), [draftOwner, bidding]);

  const draftPlayer = (id: string) =>
    setSaved((s) => {
      if (onClock(s.players) !== USER_TEAM || draftDone(s.players)) return s;
      return {
        ...s,
        players: {
          ...s.players,
          picks: [...s.players.picks, { pick: s.players.picks.length, team: USER_TEAM, id }],
        },
      };
    });

  const draftTerritory = (abbr: string) =>
    setSaved((s) => {
      const t = s.territories;
      if (!t || territoryDone(t) || territoryOnClock(t) !== USER_TEAM) return s;
      if (t.picks.some((p) => p.abbr === abbr)) return s;
      return { ...s, territories: { ...t, picks: [...t.picks, { pick: t.picks.length, team: USER_TEAM, abbr }] } };
    });

  const suggestion = useMemo(() => {
    if (phase === 'players' && onClock(pd) === USER_TEAM) return aiPlayerPick(pd, USER_TEAM);
    return null;
  }, [phase, pd]);
  const territorySuggestion = useMemo(() => {
    if (phase === 'territories' && td && territoryOnClock(td) === USER_TEAM) return aiTerritoryPick(td, USER_TEAM);
    return null;
  }, [phase, td]);

  const restart = () => {
    if (!window.confirm('Start a new draft? This one will be lost.')) return;
    setWeek(null);
    setSaved(fresh());
  };

  const available = RISK_PLAYERS.filter(
    (p) => !taken.has(p.id) && (posFilter === 'ALL' || p.pos === posFilter),
  ).slice(0, 80);

  const order = phase === 'players' ? pd.order : td?.order ?? pd.order;
  const pickNo = phase === 'players' ? pd.picks.length : td?.picks.length ?? 0;
  const perTeam = phase === 'players' ? ROUNDS : TERRITORIES_EACH;
  const clock = phase === 'players' ? onClock(pd) : td && !territoryDone(td) ? territoryOnClock(td) : -1;

  return (
    <div className="risk-page risk-draft">
      <header className="risk-page__head">
        <p className="risk-page__eyebrow">
          <Link to="/risk">Fantasy Risk</Link> · Draft
        </p>
        <h1 className="risk-page__title">
          {phase === 'players'
            ? 'Player draft'
            : phase === 'territories'
              ? 'Territory draft'
              : phase === 'bidding'
                ? 'Bidding for territories'
                : phase === 'war'
                  ? 'War'
                  : 'Board complete'}
        </h1>
        <p className="risk-page__lede">
          You and 11 AI managers. {phase === 'players'
            ? `Snake draft of 9 starters each: QB, 2 RB, 2 WR, TE, FLEX, K, DEF. A player is worth his average PPR in ${RISK_SEASON.season} (${RISK_SEASON.minGames}+ games, through week ${RISK_SEASON.throughWeek}).`
            : phase === 'territories'
              ? 'New random order, snake draft of 2 territories each. 24 of the 32 are taken; the other 8 go up for bidding next. Tap a territory on the map when you are on the clock.'
              : phase === 'bidding'
                ? 'Every open territory goes to the highest simulated score. Split your 9 players across them any way you like; the AIs bid in secret, then the scores come in live. Unbid territories go to another round until all 32 are owned.'
                : phase === 'war'
                  ? 'The turn order is drawn once and kept every round. Every roster stays one legal 9-man lineup. At the start of your turn, every region you hold whole gives you its value in trades. A trade is a challenge: name a player on any other team (eliminated teams too) and one of yours to offer; the two play one simulated week, and if yours outscores him the swap happens (both lineups must stay legal). Lose and nothing changes. Then you must attack one bordering enemy territory: your 9 against theirs, one simulated week, and the winner keeps it. No territories left and you are out; last team standing wins.'
                  : 'Every territory is owned. Here is every team, its territories, and a simulated week.'}
        </p>
      </header>

      {phase === 'players' || phase === 'territories' ? (
        <section className="risk-draft__clock">
          <div className="risk-draft__order" aria-label="Draft order">
            {order.map((t, i) => (
              <span
                className={`risk-draft__seat${t === USER_TEAM ? ' risk-draft__seat--you' : ''}${
                  t === clock ? ' risk-draft__seat--clock' : ''
                }`}
                key={t}
              >
                <span className="risk-draft__seat-n">{i + 1}</span>
                {teamName(t)}
              </span>
            ))}
          </div>
          <div className="risk-draft__status">
            <strong>
              Round {Math.floor(pickNo / TEAM_COUNT) + 1} of {perTeam}, pick {pickNo + 1}:
            </strong>{' '}
            {clock === USER_TEAM ? <span className="risk-draft__you">you are on the clock</span> : `${teamName(clock)} is picking`}
            <span className="risk-draft__controls">
              {clock !== USER_TEAM ? (
                <button className="risk-chip" onClick={() => setPaused((p) => !p)} type="button">
                  {paused ? 'Resume AI' : 'Pause AI'}
                </button>
              ) : null}
              <button className="risk-chip" onClick={restart} type="button">
                New draft
              </button>
            </span>
          </div>
        </section>
      ) : null}

      {phase === 'players' ? (
        <div className="risk-draft__grid">
          <section className="risk-draft__panel">
            <div className="risk-draft__panel-head">
              <h2 className="risk-section__title">Available</h2>
              <div className="risk-draft__filters">
                {POS_FILTERS.map((p) => (
                  <button
                    aria-pressed={posFilter === p}
                    className="risk-chip"
                    key={p}
                    onClick={() => setPosFilter(p)}
                    type="button"
                  >
                    {p === 'ALL' ? 'All' : p}
                  </button>
                ))}
              </div>
            </div>
            {suggestion ? (
              <p className="risk-draft__suggest">
                AI suggestion for you: {suggestion.why}{' '}
                <button className="risk-chip" onClick={() => draftPlayer(suggestion.id)} type="button">
                  Take it
                </button>
              </p>
            ) : null}
            <table className="risk-table">
              <thead>
                <tr>
                  <th>Player</th>
                  <th>Pos</th>
                  <th className="num">GP</th>
                  <th className="num">Avg</th>
                  <th className="num" title="Points over the last starter the league needs at his position">
                    +Repl
                  </th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {available.map((p) => {
                  const can = clock === USER_TEAM && userOpen.has(p.pos);
                  return (
                    <tr key={p.id}>
                      <td>
                        <span className="risk-table__name">{p.name}</span>{' '}
                        <span className="risk-table__team">{p.team}</span>
                      </td>
                      <td>{p.pos}</td>
                      <td className="num">{p.games}</td>
                      <td className="num">{fmt(p.avg)}</td>
                      <td className="num">{fmt(vorp(p))}</td>
                      <td>
                        {clock === USER_TEAM ? (
                          <button
                            className="risk-chip risk-chip--small"
                            disabled={!can}
                            onClick={() => draftPlayer(p.id)}
                            title={can ? 'Draft' : 'No open slot for this position'}
                            type="button"
                          >
                            Draft
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
          <aside className="risk-draft__side">
            <TeamCard roster={teams[USER_TEAM]} team={USER_TEAM} />
            <PickLog
              entries={[...pd.picks].reverse().map((p) => ({
                key: p.pick,
                head: `${p.pick + 1}. ${teamName(p.team)}`,
                body: p.why ?? `${playerLabel(p.id)} (your pick)`,
                mine: p.team === USER_TEAM,
              }))}
            />
          </aside>
        </div>
      ) : null}

      {phase === 'territories' && td ? (
        <div className="risk-draft__grid risk-draft__grid--map">
          <figure className="risk-map">
            <RiskBoardMap
              look={(abbr) => {
                const o = owner.get(abbr);
                return ownerLook(o);
              }}
              onTap={(abbr) => draftTerritory(abbr)}
              regionHolder={regionHolders(owner)}
              regionValue={(id) => REGION_VALUE.get(id) ?? 1}
            />
            <figcaption className="risk-map__legend">
              <span>Each AI has its own colour (you are amber) and its number on the logo. Red territories are still free.</span>
            </figcaption>
          </figure>
          <aside className="risk-draft__side">
            {territorySuggestion ? (
              <p className="risk-draft__suggest">
                AI suggestion for you: {territorySuggestion.why}{' '}
                <button className="risk-chip" onClick={() => draftTerritory(territorySuggestion.abbr)} type="button">
                  Take it
                </button>
              </p>
            ) : null}
            <RegionProgress owner={owner} />
            <PickLog
              entries={[...td.picks].reverse().map((p) => ({
                key: p.pick,
                head: `${p.pick + 1}. ${teamName(p.team)}`,
                body: p.why ?? `${p.abbr} (your pick)`,
                mine: p.team === USER_TEAM,
              }))}
            />
          </aside>
        </div>
      ) : null}

      {phase === 'bidding' ? (
        <>
          <div className="risk-draft__done-actions">
            <button className="risk-chip" onClick={restart} type="button">
              New draft
            </button>
          </div>
          <RiskBidding
            bidding={bidding}
            draftOwner={draftOwner}
            rosters={teams}
            seed={saved.seed}
            setBidding={(next) => setSaved((s) => ({ ...s, bidding: next }))}
          />
        </>
      ) : null}

      {phase === 'war' && saved.war ? (
        <>
          <div className="risk-draft__done-actions">
            <button className="risk-chip" onClick={restart} type="button">
              New draft
            </button>
          </div>
          <RiskWar
            setWar={(fn) => setSaved((s) => (s.war ? { ...s, war: fn(s.war) } : s))}
            war={saved.war}
          />
        </>
      ) : null}

      {phase === 'done' && td ? (
        <>
          <section className="risk-draft__done-actions">
            <button
              className="risk-chip"
              onClick={() => {
                const r = rng(Math.floor(Math.random() * 2 ** 31));
                setWeek(teams.map((t) => simulateWeek(t, r)));
              }}
              type="button"
            >
              Simulate a week
            </button>
            <button
              className="risk-chip risk-chip--cta"
              onClick={() => setSaved((s) => ({ ...s, war: newWar(s.seed, owner, teams) }))}
              type="button"
            >
              Start the war
            </button>
            <button className="risk-chip" onClick={restart} type="button">
              New draft
            </button>
            <span className="risk-page__hint">
              A week draws every player from this season's real weekly scores at his position, scaled to his
              average: better players swing more, and RB, WR and TE booms run longer than busts.
            </span>
          </section>
          <figure className="risk-map">
            <RiskBoardMap
              look={(abbr) => {
                const o = owner.get(abbr);
                return ownerLook(o);
              }}
              regionHolder={regionHolders(owner)}
              regionValue={(id) => REGION_VALUE.get(id) ?? 1}
            />
          </figure>
          <section className="risk-teams">
            {teams
              .map((roster, team) => ({ roster, team, mean: teamRange(roster).mean }))
              .sort((a, b) => b.mean - a.mean)
              .map(({ roster, team }) => (
                <TeamCard
                  key={team}
                  owner={owner}
                  roster={roster}
                  team={team}
                  weekScore={week ? week[team] : undefined}
                />
              ))}
          </section>
        </>
      ) : null}
    </div>
  );
}

function playerLabel(id: string) {
  const p = RISK_PLAYERS.find((x) => x.id === id);
  return p ? `${p.name} (${p.pos}, ${fmt(p.avg)})` : id;
}

function TeamCard({
  team,
  roster,
  owner,
  weekScore,
}: {
  team: number;
  roster: RiskPlayer[];
  owner?: Map<string, number>;
  weekScore?: number;
}) {
  const { seated } = seat(roster);
  const range = teamRange(roster);
  const used = new Set<number>();
  const rows = SLOTS.map((slot) => {
    const i = seated.findIndex((s, k) => s.slot === slot && !used.has(k));
    if (i >= 0) used.add(i);
    return { slot, player: i >= 0 ? seated[i].player : null };
  });
  const mine = owner ? [...owner.entries()].filter(([, o]) => o === team).map(([t]) => t) : [];
  const held = owner ? regionsHeld(owner, team) : [];
  return (
    <div className={`risk-team${team === USER_TEAM ? ' risk-team--you' : ''}`}>
      <div className="risk-team__head">
        <span className="risk-team__name">{teamName(team)}</span>
        <span className="risk-team__total">
          {roster.length ? `${fmt(range.mean)} expected` : 'No picks yet'}
          {roster.length === ROUNDS ? (
            <span className="risk-team__range">
              {' '}
              (80%: {Math.round(range.low)} to {Math.round(range.high)})
            </span>
          ) : null}
        </span>
      </div>
      {weekScore !== undefined ? <p className="risk-team__week">This week: {fmt(weekScore)}</p> : null}
      <ul className="risk-team__slots">
        {rows.map((r, k) => (
          <li key={k}>
            <span className="risk-team__slot">{r.slot}</span>
            {r.player ? (
              <>
                <span className="risk-team__player">{r.player.name}</span>
                <span className="risk-team__avg">{fmt(r.player.avg)}</span>
              </>
            ) : (
              <span className="risk-team__empty">empty</span>
            )}
          </li>
        ))}
      </ul>
      {owner ? (
        <div className="risk-team__terr">
          {mine.map((abbr) => (
            <span className="risk-team__terr-chip" key={abbr}>
              <img alt="" height={16} src={logoUrl(abbr)} width={16} />
              {abbr}
              <span className="risk-team__terr-region">{REGION_OF.get(abbr)?.name}</span>
            </span>
          ))}
          {held.length ? (
            <span className="risk-team__held">
              Holds {held.map((r) => `${r.name} (trades ${REGION_VALUE.get(r.id)})`).join(', ')}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RegionProgress({ owner }: { owner: Map<string, number> }) {
  return (
    <section className="risk-draft__panel">
      <h2 className="risk-section__title">Regions</h2>
      <ul className="risk-progress">
        {RISK_REGIONS.map((r) => {
          const owners = r.teams.map((t) => owner.get(t));
          return (
            <li key={r.id}>
              <span className="risk-progress__name">
                {r.name} <span className="risk-progress__value">trades {REGION_VALUE.get(r.id)}</span>
              </span>
              <span className="risk-progress__cells">
                {r.teams.map((t, i) => {
                  const o = owners[i];
                  return (
                    <span
                      className={`risk-progress__cell${o === USER_TEAM ? ' risk-progress__cell--you' : ''}${
                        o !== undefined && o !== USER_TEAM ? ' risk-progress__cell--taken' : ''
                      }`}
                      key={t}
                      title={o === undefined ? `${t}: free` : `${t}: ${teamName(o)}`}
                    >
                      {o === undefined ? t : o === USER_TEAM ? 'YOU' : o}
                    </span>
                  );
                })}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function PickLog({ entries }: { entries: Array<{ key: number; head: string; body: string; mine: boolean }> }) {
  return (
    <section className="risk-draft__panel">
      <h2 className="risk-section__title">Picks, newest first</h2>
      {entries.length ? (
        <ol className="risk-log">
          {entries.slice(0, 40).map((e) => (
            <li className={e.mine ? 'risk-log__you' : ''} key={e.key}>
              <strong>{e.head}</strong> {e.body}
            </li>
          ))}
        </ol>
      ) : (
        <p className="risk-page__hint">No picks yet.</p>
      )}
    </section>
  );
}

