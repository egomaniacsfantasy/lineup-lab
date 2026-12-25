import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  MAP_H,
  MAP_W,
  TERRITORIES,
  US_OUTLINE,
  project,
  type Territory,
} from '../data/nflTerritories';
import { BORDERS, RISK_REGIONS, TERRITORY_SHAPES, type RiskRegion } from '../data/riskMap';
import { apiUrl } from '../services/apiBase';
import './FantasyRiskPage.css';

/**
 * Fantasy Risk, the board.
 *
 * A prototype for a Risk-style league format. The 32 NFL teams are the
 * territories. Each one covers the land closer to its stadium than to any
 * other, and two teams can attack each other when their land touches. Teams
 * are grouped into regions by US geography, and a region is worth more the
 * harder it is to hold. Nothing is owned yet; this page is for looking at the
 * board and arguing about it.
 */

type Selection = { kind: 'none' } | { kind: 'team'; abbr: string } | { kind: 'region'; id: string };

const LOGO = 26;
const BY_ABBR = new Map(TERRITORIES.map((t) => [t.abbr, t]));
const REGION_OF = new Map(RISK_REGIONS.flatMap((r) => r.teams.map((t) => [t, r] as const)));

const logoUrl = (abbr: string) => apiUrl(`/api/img/logo/${abbr.toLowerCase()}`);

function placed(t: Territory) {
  const [x, y] = project(t.lon, t.lat);
  const [dx, dy] = t.nudge ?? [0, 0];
  return { home: [x, y] as const, at: [x + dx, y + dy] as const };
}

const NEIGHBOURS = new Map<string, string[]>();
for (const [a, b] of BORDERS) {
  NEIGHBOURS.set(a, [...(NEIGHBOURS.get(a) ?? []), b]);
  NEIGHBOURS.set(b, [...(NEIGHBOURS.get(b) ?? []), a]);
}

interface RegionStats {
  /** Territories in the region that touch a team outside it. */
  frontline: string[];
  /** Borders crossing into the region: every way an enemy can come in. */
  routes: number;
  /** Outside teams that can attack into the region. */
  attackers: string[];
  /** How hard the region is to hold: territories + front line + attack routes in. */
  score: number;
  /** Trades a turn while you hold the whole region. */
  value: number;
}

/**
 * The sum rule. Every territory you must take, every one you must guard and
 * every route an enemy can come in by counts one point. The regions fall in
 * three clear bands (7 to 10, 13 to 16, 20 and up), so the cut points sit in
 * the gaps rather than on top of any region.
 */
const stealValue = (score: number) => (score <= 11 ? 1 : score <= 18 ? 2 : 3);

function regionStats(r: RiskRegion): RegionStats {
  const inside = new Set(r.teams);
  const frontline = r.teams.filter((t) => (NEIGHBOURS.get(t) ?? []).some((n) => !inside.has(n)));
  let routes = 0;
  const attackers = new Set<string>();
  for (const t of r.teams) {
    for (const n of NEIGHBOURS.get(t) ?? []) {
      if (!inside.has(n)) {
        routes += 1;
        attackers.add(n);
      }
    }
  }
  const score = r.teams.length + frontline.length + routes;
  return { frontline, routes, attackers: [...attackers].sort(), score, value: stealValue(score) };
}

const STATS = new Map(RISK_REGIONS.map((r) => [r.id, regionStats(r)]));

/* Neighbouring regions get different shades so the regions read apart. The
   shades are neutral on purpose: colour on this site means you, a selection,
   or money, and a region is none of those. */
const SHADE = (() => {
  const touches = (a: RiskRegion, b: RiskRegion) =>
    BORDERS.some(
      ([x, y]) =>
        (a.teams.includes(x) && b.teams.includes(y)) || (a.teams.includes(y) && b.teams.includes(x)),
    );
  const shade = new Map<string, number>();
  for (const r of RISK_REGIONS) {
    const used = new Set(
      RISK_REGIONS.filter((o) => shade.has(o.id) && touches(r, o)).map((o) => shade.get(o.id)),
    );
    let s = 0;
    while (used.has(s)) s += 1;
    shade.set(r.id, s);
  }
  return shade;
})();

const outlinePath =
  US_OUTLINE.map(([lon, lat], i) => {
    const [x, y] = project(lon, lat);
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ') + ' Z';

const teamLabel = (abbr: string) => {
  const t = BY_ABBR.get(abbr);
  return t ? `${t.city} ${t.name}` : abbr;
};

const SORTED_REGIONS = [...RISK_REGIONS].sort(
  (a, b) => (STATS.get(a.id)?.score ?? 0) - (STATS.get(b.id)?.score ?? 0),
);

export function FantasyRiskPage() {
  const [sel, setSel] = useState<Selection>({ kind: 'none' });
  const [allLines, setAllLines] = useState(true);

  const selTeam = sel.kind === 'team' ? sel.abbr : null;
  const selRegion = sel.kind === 'region' ? RISK_REGIONS.find((r) => r.id === sel.id) ?? null : null;

  /** Which teams are lit. Everything else fades while something is selected. */
  const lit = useMemo(() => {
    if (selTeam) return new Set([selTeam, ...(NEIGHBOURS.get(selTeam) ?? [])]);
    if (selRegion) return new Set([...selRegion.teams, ...(STATS.get(selRegion.id)?.attackers ?? [])]);
    return null;
  }, [selTeam, selRegion]);

  const lineState = (a: string, b: string): 'hot' | 'quiet' | 'hidden' => {
    if (selTeam) return a === selTeam || b === selTeam ? 'hot' : 'hidden';
    if (selRegion) {
      const ia = selRegion.teams.includes(a);
      const ib = selRegion.teams.includes(b);
      if (ia !== ib) return 'hot';
      return ia && ib ? 'quiet' : 'hidden';
    }
    return allLines ? 'quiet' : 'hidden';
  };

  const pickTeam = (abbr: string) =>
    setSel((s) => (s.kind === 'team' && s.abbr === abbr ? { kind: 'none' } : { kind: 'team', abbr }));
  const pickRegion = (id: string) =>
    setSel((s) => (s.kind === 'region' && s.id === id ? { kind: 'none' } : { kind: 'region', id }));

  return (
    <div className="risk-page">
      <header className="risk-page__head">
        <p className="risk-page__eyebrow">Labs prototype</p>
        <h1 className="risk-page__title">Fantasy Risk</h1>
        <p className="risk-page__lede">
          Each NFL team owns the land closer to its stadium than to any other. Teams whose land
          touches can attack each other. The board is split into 9 regions by US geography: hold
          a whole region and you get trades every turn. Each trade is a challenge: offer one of your players for one of theirs, the two play one simulated week, and the swap only happens if yours scores more. A region's score is its territories plus its front-line territories plus its attack routes in: up to 11 is worth 1 trade, 12 to 18 is worth 2, 19 and up is worth 3.
        </p>
      </header>

      <div className="risk-page__filters">
        <button
          aria-pressed={allLines}
          className="risk-chip"
          onClick={() => setAllLines((v) => !v)}
          type="button"
        >
          Attack lines {allLines ? 'on' : 'off'}
        </button>
        {sel.kind !== 'none' ? (
          <button className="risk-chip" onClick={() => setSel({ kind: 'none' })} type="button">
            Clear selection
          </button>
        ) : null}
        <span className="risk-page__hint">Tap a team or a region.</span>
        <Link className="risk-chip risk-chip--cta" to="/risk/draft">
          Start a draft
        </Link>
      </div>

      <figure className="risk-map">
        <svg
          aria-label="Fantasy Risk board: 32 NFL territories in 9 regions"
          className="risk-map__svg"
          role="img"
          viewBox={`0 0 ${MAP_W} ${MAP_H}`}
        >
          <defs>
            <clipPath id="risk-logo-clip" clipPathUnits="objectBoundingBox">
              <circle cx="0.5" cy="0.5" r="0.5" />
            </clipPath>
          </defs>
          <path className="risk-map__land" d={outlinePath} />

          {/* Territories, shaded by region. */}
          {TERRITORIES.map((t) => {
            const region = REGION_OF.get(t.abbr);
            const shade = region ? SHADE.get(region.id) ?? 0 : 0;
            const hot =
              (selTeam && t.abbr === selTeam) || (selRegion && selRegion.teams.includes(t.abbr));
            const dim = lit && !lit.has(t.abbr);
            return (
              <path
                className={`risk-terr risk-terr--s${shade}${hot ? ' risk-terr--hot' : ''}${
                  dim ? ' risk-terr--dim' : ''
                }`}
                d={TERRITORY_SHAPES[t.abbr]}
                key={t.abbr}
                onClick={() => pickTeam(t.abbr)}
              />
            );
          })}

          {/* Region outlines on top of the territory borders. */}
          {RISK_REGIONS.map((r) => (
            <path
              className={`risk-region${selRegion?.id === r.id ? ' risk-region--hot' : ''}`}
              d={r.shape}
              key={r.id}
            />
          ))}

          {/* Attack lines between stadiums. */}
          {BORDERS.map(([a, b]) => {
            const state = lineState(a, b);
            if (state === 'hidden') return null;
            const ta = BY_ABBR.get(a);
            const tb = BY_ABBR.get(b);
            if (!ta || !tb) return null;
            const pa = placed(ta).at;
            const pb = placed(tb).at;
            return (
              <line
                className={`risk-line risk-line--${state}`}
                key={`${a}-${b}`}
                x1={pa[0]}
                x2={pb[0]}
                y1={pa[1]}
                y2={pb[1]}
              />
            );
          })}

          {/* Teams. */}
          {TERRITORIES.map((t) => {
            const { home, at } = placed(t);
            const dim = lit && !lit.has(t.abbr);
            return (
              <g
                className={`risk-node${dim ? ' risk-node--dim' : ''}${t.abbr === selTeam ? ' risk-node--focus' : ''}`}
                key={t.abbr}
                onClick={() => pickTeam(t.abbr)}
              >
                <title>{`${t.city} ${t.name} (${REGION_OF.get(t.abbr)?.name ?? ''})`}</title>
                {t.nudge ? (
                  <>
                    <line className="risk-node__leader" x1={home[0]} x2={at[0]} y1={home[1]} y2={at[1]} />
                    <circle className="risk-node__home" cx={home[0]} cy={home[1]} r={2} />
                  </>
                ) : null}
                <circle className="risk-node__disc" cx={at[0]} cy={at[1]} r={LOGO / 2 + 2.5} />
                <image
                  clipPath="url(#risk-logo-clip)"
                  height={LOGO}
                  href={logoUrl(t.abbr)}
                  width={LOGO}
                  x={at[0] - LOGO / 2}
                  y={at[1] - LOGO / 2}
                />
              </g>
            );
          })}

          {/* Region names. */}
          {RISK_REGIONS.map((r) => (
            <g
              className={`risk-label${selRegion?.id === r.id ? ' risk-label--hot' : ''}`}
              key={r.id}
              onClick={() => pickRegion(r.id)}
            >
              <text x={r.label[0]} y={r.label[1] - 4}>
                {r.name.toUpperCase()}
              </text>
              <text className="risk-label__value" x={r.label[0]} y={r.label[1] + 9}>
                {`Trades ${STATS.get(r.id)?.value ?? 0}`}
              </text>
            </g>
          ))}
        </svg>
        <figcaption className="risk-map__legend">
          <span className="risk-legend risk-legend--region">Region border</span>
          <span className="risk-legend risk-legend--terr">Territory border</span>
          <span className="risk-legend risk-legend--line">Attack line</span>
        </figcaption>
      </figure>

      <Detail selRegion={selRegion} selTeam={selTeam} onPickTeam={pickTeam} />

      <section aria-label="Regions" className="risk-regions">
        <h2 className="risk-section__title">Regions, easiest to hold first</h2>
        <div className="risk-regions__grid">
          {SORTED_REGIONS.map((r) => {
            const s = STATS.get(r.id);
            return (
              <button
                aria-pressed={selRegion?.id === r.id}
                className="risk-div"
                key={r.id}
                onClick={() => pickRegion(r.id)}
                type="button"
              >
                <span className="risk-div__head">
                  <span className="risk-div__name">{r.name}</span>
                  <span className="risk-div__value">Trades {s?.value}</span>
                </span>
                <span className="risk-div__stats">
                  {r.teams.length} territories + {s?.frontline.length} on the front line +{' '}
                  {s?.routes} attack routes in = <strong className="risk-div__score">{s?.score}</strong>
                </span>
                <ul className="risk-div__teams">
                  {r.teams.map((abbr) => (
                    <li className="risk-div__team" key={abbr}>
                      <img alt="" height={20} loading="lazy" src={logoUrl(abbr)} width={20} />
                      <span>{teamLabel(abbr)}</span>
                    </li>
                  ))}
                </ul>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function Detail({
  selTeam,
  selRegion,
  onPickTeam,
}: {
  selTeam: string | null;
  selRegion: RiskRegion | null;
  onPickTeam: (abbr: string) => void;
}) {
  if (selTeam) {
    const n = [...(NEIGHBOURS.get(selTeam) ?? [])].sort();
    const region = REGION_OF.get(selTeam);
    return (
      <section className="risk-detail" aria-live="polite">
        <h2 className="risk-detail__title">
          {teamLabel(selTeam)} <span className="risk-detail__sub">{region?.name}</span>
        </h2>
        <p className="risk-detail__body">
          Borders {n.length} territories. It can attack, and be attacked by:
        </p>
        <div className="risk-detail__chips">
          {n.map((abbr) => (
            <button className="risk-chip risk-chip--team" key={abbr} onClick={() => onPickTeam(abbr)} type="button">
              <img alt="" height={18} src={logoUrl(abbr)} width={18} />
              {abbr}
              {REGION_OF.get(abbr)?.id !== region?.id ? (
                <span className="risk-chip__note">{REGION_OF.get(abbr)?.name}</span>
              ) : null}
            </button>
          ))}
        </div>
      </section>
    );
  }
  if (selRegion) {
    const s = STATS.get(selRegion.id);
    return (
      <section className="risk-detail" aria-live="polite">
        <h2 className="risk-detail__title">
          {selRegion.name}{' '}
          <span className="risk-detail__sub">
            Trades {STATS.get(selRegion.id)?.value} · score {STATS.get(selRegion.id)?.score}
          </span>
        </h2>
        <p className="risk-detail__body">
          {selRegion.teams.length} territories. To hold it you defend {s?.frontline.length} front-line{' '}
          {s?.frontline.length === 1 ? 'territory' : 'territories'} ({s?.frontline.join(', ')}) against{' '}
          {s?.routes} attack routes from {s?.attackers.length} outside teams:
        </p>
        <div className="risk-detail__chips">
          {s?.attackers.map((abbr) => (
            <button className="risk-chip risk-chip--team" key={abbr} onClick={() => onPickTeam(abbr)} type="button">
              <img alt="" height={18} src={logoUrl(abbr)} width={18} />
              {abbr}
            </button>
          ))}
        </div>
      </section>
    );
  }
  return null;
}
