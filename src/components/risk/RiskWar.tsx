import { useEffect, useMemo, useState } from 'react';
import type { RiskPlayer } from '../../data/riskPlayers';
import { PLAYERS_BY_ID, REGION_OF, REGION_VALUE, USER_TEAM } from '../../risk/engine';
import {
  aiStep,
  alive,
  attack,
  attackOptions,
  endTurn,
  heldRegions,
  onTurn,
  MIN_ROSTER,
  steal,
  stealOptions,
  teamMoments,
  type Battle,
  type WarState,
} from '../../risk/war';
import { apiUrl } from '../../services/apiBase';
import { ownerLook, regionHolders, teamColor } from '../../risk/colors';
import { RiskBoardMap, type BoardLine } from './RiskBoardMap';

/**
 * The war, one turn at a time. AI turns play themselves (steal, attack,
 * result) with a pause between steps so you can follow the board; on your
 * turn you steal (if you held a region when the turn began), then pick an
 * attack from the options, each with its chance and expected scores.
 */

const logoUrl = (abbr: string) => apiUrl(`/api/img/logo/${abbr.toLowerCase()}`);
const fmt = (n: number) => n.toFixed(1);
const name = (t: number) => (t === USER_TEAM ? 'You' : `AI ${t}`);
const pl = (id: string) => PLAYERS_BY_ID.get(id) as RiskPlayer;
const DELAY = { normal: { steal: 700, attack: 900, result: 1600 }, fast: { steal: 60, attack: 60, result: 90 } };

export function RiskWar({ war, setWar }: { war: WarState; setWar: (fn: (w: WarState) => WarState) => void }) {
  const [paused, setPaused] = useState(false);
  const [speed, setSpeed] = useState<'normal' | 'fast'>('normal');
  const [picked, setPicked] = useState<string | null>(null);
  const team = onTurn(war);
  const userOut = war.eliminated.includes(USER_TEAM);
  const aiTurn = war.stage !== 'over' && (team !== USER_TEAM || userOut);
  const owner = useMemo(() => new Map(Object.entries(war.owner)), [war.owner]);

  // AI turns play themselves.
  useEffect(() => {
    if (!aiTurn || paused) return;
    let ms = DELAY[speed][war.stage as 'steal' | 'attack' | 'result'] ?? 500;
    // Leave time to watch a battle you are in.
    const b = war.battle;
    if (war.stage === 'result' && speed === 'normal' && b && (b.attacker === USER_TEAM || b.defender === USER_TEAM)) {
      ms = 1200 + 140 * (b.att.length + b.def.length);
    }
    const id = window.setTimeout(() => setWar((w) => aiStep(w)), ms);
    return () => window.clearTimeout(id);
  }, [aiTurn, paused, speed, war, setWar]);

  const myTurn = !aiTurn && war.stage !== 'over' && team === USER_TEAM;
  const options = useMemo(
    () => (myTurn && war.stage === 'attack' ? attackOptions(war, USER_TEAM) : []),
    [myTurn, war],
  );
  const steals = useMemo(
    () => (myTurn && war.stage === 'steal' ? stealOptions(war, USER_TEAM) : []),
    [myTurn, war],
  );
  const choice = options.find((o) => o.target === picked) ?? null;

  const lines: BoardLine[] = [];
  if (myTurn && war.stage === 'attack') {
    for (const o of options) lines.push({ from: o.from, to: o.target, hot: o.target === picked });
  } else if (war.battle && war.stage === 'result') {
    lines.push({ from: war.battle.from, to: war.battle.target, hot: true });
  }

  const standings = alive(war)
    .map((t) => ({
      t,
      terr: Object.values(war.owner).filter((o) => o === t).length,
      held: heldRegions(owner, t),
      size: (war.rosters[t] ?? []).length,
      exp: teamMoments(war.rosters[t] ?? []).m,
    }))
    .sort((a, b) => b.terr - a.terr || b.exp - a.exp);

  return (
    <div className="risk-war">
      <section className="risk-draft__clock">
        <div className="risk-draft__order" aria-label="Turn order">
          {war.order.map((t, i) => (
            <span
              className={`risk-draft__seat${t === USER_TEAM ? ' risk-draft__seat--you' : ''}${
                i === war.turn && war.stage !== 'over' ? ' risk-draft__seat--clock' : ''
              }${war.eliminated.includes(t) ? ' risk-draft__seat--out' : ''}`}
              key={t}
            >
              <span className="risk-draft__seat-n">{i + 1}</span>
              {name(t)}
            </span>
          ))}
        </div>
        <div className="risk-draft__status">
          <strong>Round {war.round}:</strong>{' '}
          {war.stage === 'over' ? (
            <span className={war.winner === USER_TEAM ? 'risk-draft__you' : ''}>
              {war.winner === USER_TEAM ? 'you hold the whole board' : `${name(war.winner ?? -1)} holds the whole board`}
            </span>
          ) : myTurn ? (
            <span className="risk-draft__you">your turn</span>
          ) : (
            `${name(team)} is playing`
          )}
          {userOut && war.stage !== 'over' ? <span className="risk-page__hint">You are out. Watching the AIs.</span> : null}
          <span className="risk-draft__controls">
            {aiTurn ? (
              <>
                <button className="risk-chip" onClick={() => setPaused((p) => !p)} type="button">
                  {paused ? 'Resume' : 'Pause'}
                </button>
                <button
                  aria-pressed={speed === 'fast'}
                  className="risk-chip"
                  onClick={() => setSpeed((s) => (s === 'fast' ? 'normal' : 'fast'))}
                  type="button"
                >
                  Fast
                </button>
              </>
            ) : null}
          </span>
        </div>
      </section>

      <figure className="risk-map risk-war__map">
        <RiskBoardMap
          lines={lines}
          look={(abbr) => {
            const o = owner.get(abbr);
            const isTarget = myTurn && war.stage === 'attack' && options.some((x) => x.target === abbr);
            const inBattle = war.stage === 'result' && war.battle && (war.battle.target === abbr || war.battle.from === abbr);
            const look = ownerLook(o);
            if (isTarget) look.className = abbr === picked ? 'risk-terr--picked' : 'risk-terr--target';
            if (inBattle && abbr === war.battle?.target) look.className = 'risk-terr--picked';
            look.dim = myTurn && war.stage === 'attack' ? !isTarget && o !== USER_TEAM : false;
            return look;
          }}
          regionHolder={regionHolders(owner)}
          onTap={(abbr) => {
            if (options.some((o) => o.target === abbr)) setPicked(abbr);
          }}
          regionValue={(id) => REGION_VALUE.get(id) ?? 1}
        />
        <figcaption className="risk-map__legend">
          <span>
            {myTurn && war.stage === 'attack'
              ? 'White-edged territories are the ones you can attack; tap one or pick from the list.'
              : 'Each AI has its own colour and number (you are amber). A thick coloured outline and a label mean that team holds the whole region.'}
          </span>
        </figcaption>
      </figure>

      <div className="risk-draft__grid">
        <div className="risk-bid__main">
          {myTurn && war.stage === 'steal' ? (
            <section className="risk-draft__panel">
              <div className="risk-draft__panel-head">
                <h2 className="risk-section__title">
                  Steal {war.stealsLeft} {war.stealsLeft === 1 ? 'player' : 'players'}
                </h2>
                {steals[0] ? (
                  <button className="risk-chip" onClick={() => setWar((w) => steal(w, steals[0].id))} type="button">
                    AI pick: {pl(steals[0].id).name}
                  </button>
                ) : null}
              </div>
              <p className="risk-page__hint">
                You held {heldRegions(owner, USER_TEAM).map((r) => `${r.name} (${REGION_VALUE.get(r.id)})`).join(' and ')}{' '}
                when your turn began. Take anyone: teams still playing keep at least {MIN_ROSTER} players, and every player of an eliminated team is up for grabs. Your roster grows.
              </p>
              <table className="risk-table">
                <thead>
                  <tr>
                    <th>Player</th>
                    <th>Pos</th>
                    <th>From</th>
                    <th className="num">Avg</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {steals.slice(0, 40).map((o) => (
                    <tr key={o.id}>
                      <td>
                        <span className="risk-table__name">{pl(o.id).name}</span>{' '}
                        <span className="risk-table__team">{pl(o.id).team}</span>
                      </td>
                      <td>{pl(o.id).pos}</td>
                      <td>{name(o.from)}</td>
                      <td className="num">{fmt(pl(o.id).avg)}</td>
                      <td>
                        <button
                          className="risk-chip risk-chip--small"
                          onClick={() => setWar((w) => steal(w, o.id))}
                          type="button"
                        >
                          Steal
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ) : null}

          {myTurn && war.stage === 'attack' ? (
            <section className="risk-draft__panel">
              <div className="risk-draft__panel-head">
                <h2 className="risk-section__title">Attack</h2>
                <button
                  className="risk-chip risk-chip--cta"
                  disabled={!choice}
                  onClick={() => {
                    if (!choice) return;
                    setWar((w) => attack(w, choice.target));
                    setPicked(null);
                  }}
                  type="button"
                >
                  {choice ? `Attack ${choice.target}` : 'Pick a target'}
                </button>
              </div>
              <p className="risk-page__hint">
                You must attack once. Your whole roster against theirs, one simulated week; win and the territory is
                yours, lose and nothing else happens. Sorted by the AI's rating (chance times what it is worth).
              </p>
              <ul className="risk-war__opts">
                {options.map((o, i) => (
                  <li key={o.target}>
                    <button
                      aria-pressed={picked === o.target}
                      className="risk-war__opt"
                      onClick={() => setPicked(o.target)}
                      type="button"
                    >
                      <img alt="" height={22} src={logoUrl(o.target)} width={22} />
                      <span className="risk-war__opt-main">
                        <span className="risk-bid__abbr">
                          {o.target} <span className="risk-bid__region">{name(o.defender)}, {REGION_OF.get(o.target)?.name}</span>
                        </span>
                        <span className="risk-war__opt-sub">
                          You {fmt(o.attMean)} (sd {fmt(o.attSd)}) vs {fmt(o.defMean)} (sd {fmt(o.defSd)}), from {o.from}
                          {o.notes.length ? `; ${o.notes.join(', ')}` : ''}
                        </span>
                      </span>
                      <span className="risk-war__opt-p">
                        {Math.round(o.pWin * 100)}%{i === 0 ? <span className="risk-war__ai">AI pick</span> : null}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {war.battle && (war.stage === 'result' || war.stage === 'over') ? (
            <BattleCard
              battle={war.battle}
              key={`${war.battle.round}-${war.battle.attacker}-${war.battle.target}-${war.log.length}`}
              animate={war.battle.attacker === USER_TEAM || war.battle.defender === USER_TEAM ? speed === 'normal' : false}
              onEnd={myTurn && war.stage === 'result' ? () => setWar((w) => endTurn(w)) : undefined}
            />
          ) : myTurn && war.stage === 'result' ? (
            <section className="risk-draft__panel">
              <button className="risk-chip risk-chip--cta" onClick={() => setWar((w) => endTurn(w))} type="button">
                End turn
              </button>
            </section>
          ) : null}
        </div>

        <aside className="risk-draft__side">
          <section className="risk-draft__panel">
            <h2 className="risk-section__title">Standings</h2>
            <table className="risk-table">
              <thead>
                <tr>
                  <th>Team</th>
                  <th className="num">Terr</th>
                  <th className="num" title="Players stolen per turn from regions held">
                    Steal
                  </th>
                  <th className="num">Roster</th>
                  <th className="num">Exp</th>
                </tr>
              </thead>
              <tbody>
                {standings.map((s) => (
                  <tr className={s.t === USER_TEAM ? 'risk-war__you' : ''} key={s.t}>
                    <td title={s.held.map((r) => r.name).join(', ')}>
                      <span className="risk-war__swatch" style={{ background: teamColor(s.t) }} />
                      {name(s.t)}
                    </td>
                    <td className="num">{s.terr}</td>
                    <td className="num">{s.held.reduce((n, r) => n + (REGION_VALUE.get(r.id) ?? 1), 0) || ''}</td>
                    <td className="num">{s.size}</td>
                    <td className="num">{fmt(s.exp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {war.eliminated.length ? (
              <p className="risk-page__hint">
                Out: {war.eliminated.map(name).join(', ')}. Their players stay on the board for anyone to steal.
              </p>
            ) : null}
          </section>
          <section className="risk-draft__panel">
            <h2 className="risk-section__title">Log, newest first</h2>
            <ol className="risk-log">
              {[...war.log]
                .reverse()
                .slice(0, 60)
                .map((l) => (
                  <li className={l.team === USER_TEAM ? 'risk-log__you' : ''} key={l.n}>
                    <strong>R{l.round}</strong> {l.text}
                    {l.why ? <span className="risk-war__why"> ({l.why})</span> : null}
                  </li>
                ))}
            </ol>
          </section>
        </aside>
      </div>

      <section className="risk-war__rosters">
        <h2 className="risk-section__title">Every lineup</h2>
        <div className="risk-teams">
          {[...alive(war), ...war.eliminated].map((t) => {
            const ids = [...(war.rosters[t] ?? [])].sort((a, b) => pl(b).avg - pl(a).avg);
            const out = war.eliminated.includes(t);
            const held = heldRegions(owner, t);
            const terr = Object.values(war.owner).filter((o) => o === t).length;
            return (
              <div className={`risk-team${t === USER_TEAM ? ' risk-team--you' : ''}${out ? ' risk-team--out' : ''}`} key={t}>
                <div className="risk-team__head">
                  <span className="risk-team__name">
                    <span className="risk-war__swatch" style={{ background: teamColor(t) }} />
                    {name(t)}
                    {out ? ' (out)' : ''}
                  </span>
                  <span className="risk-team__total">
                    {fmt(teamMoments(war.rosters[t] ?? []).m)} expected, {ids.length} players
                  </span>
                </div>
                <p className="risk-team__week">
                  {out
                    ? 'Eliminated; these players can be stolen.'
                    : `${terr} ${terr === 1 ? 'territory' : 'territories'}${
                        held.length ? `, holds ${held.map((r) => `${r.name} (steal ${REGION_VALUE.get(r.id)})`).join(', ')}` : ''
                      }`}
                </p>
                <ul className="risk-team__slots risk-war__roster">
                  {ids.map((id) => (
                    <li key={id}>
                      <span className="risk-team__slot">{pl(id).pos}</span>
                      <span className="risk-team__player">{pl(id).name}</span>
                      <span className="risk-team__avg">{fmt(pl(id).avg)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function BattleCard({ battle, animate, onEnd }: { battle: Battle; animate: boolean; onEnd?: () => void }) {
  // Interleave the two rosters, weakest first, so the totals race.
  const events = useMemo(() => {
    const a = [...battle.att].sort((x, y) => pl(x.id).avg - pl(y.id).avg);
    const d = [...battle.def].sort((x, y) => pl(x.id).avg - pl(y.id).avg);
    const out: Array<{ side: 'att' | 'def'; id: string; score: number }> = [];
    for (let i = 0; i < Math.max(a.length, d.length); i += 1) {
      if (i < a.length) out.push({ side: 'att', ...a[i] });
      if (i < d.length) out.push({ side: 'def', ...d[i] });
    }
    return out;
  }, [battle]);
  const [step, setStep] = useState(animate ? 0 : events.length);
  const done = step >= events.length;
  useEffect(() => {
    if (done) return;
    const id = window.setTimeout(() => setStep((s) => s + 1), 140);
    return () => window.clearTimeout(id);
  }, [step, done]);

  const shown = events.slice(0, step);
  const tot = (side: 'att' | 'def') => shown.filter((e) => e.side === side).reduce((s, e) => s + e.score, 0);
  const top = Math.max(1, tot('att'), tot('def'));
  const side = (s: 'att' | 'def') => {
    const t = s === 'att' ? battle.attacker : battle.defender;
    const won = done && (s === 'att') === battle.attackerWon;
    return (
      <li className={`${t === USER_TEAM ? 'risk-bid__row--you' : ''}${won ? ' risk-bid__row--won' : ''}`}>
        <span className="risk-bid__team">{name(t)}</span>
        <span className="risk-bid__bar">
          <span style={{ width: `${(100 * tot(s)) / top}%` }} />
        </span>
        <span className="risk-bid__total">{fmt(tot(s))}</span>
        <span className="risk-bid__who">
          {shown
            .filter((e) => e.side === s)
            .map((e) => `${pl(e.id).name} ${fmt(e.score)}`)
            .join(', ')}
        </span>
      </li>
    );
  };
  return (
    <section className={`risk-bid__card${done && battle.attackerWon && battle.attacker === USER_TEAM ? ' risk-bid__card--yours' : ''}`}>
      <div className="risk-bid__terr-head">
        <img alt="" height={22} src={logoUrl(battle.target)} width={22} />
        <span className="risk-bid__abbr">
          {name(battle.attacker)} {battle.attacker === USER_TEAM ? 'attack' : 'attacks'} {battle.target}
        </span>
        <span className="risk-bid__region">
          from {battle.from}, {Math.round(battle.pWin * 100)}% to win
        </span>
        <span className="risk-bid__result">
          {done ? (battle.attackerWon ? `${battle.target} falls` : 'Held') : 'Scoring'}
        </span>
      </div>
      <ul className="risk-bid__rows">
        {side('att')}
        {side('def')}
      </ul>
      <div className="risk-bid__lock">
        {!done ? (
          <button className="risk-chip" onClick={() => setStep(events.length)} type="button">
            Skip
          </button>
        ) : (
          <span />
        )}
        {onEnd && done ? (
          <button className="risk-chip risk-chip--cta" onClick={onEnd} type="button">
            End turn
          </button>
        ) : null}
      </div>
    </section>
  );
}
