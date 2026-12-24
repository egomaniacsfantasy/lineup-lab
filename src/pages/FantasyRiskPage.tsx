import { useMemo, useState } from 'react';
import {
  CONFERENCES,
  DIVISIONS,
  MAP_H,
  MAP_W,
  TERRITORIES,
  US_OUTLINE,
  divisionKey,
  project,
  type Conference,
  type Territory,
} from '../data/nflTerritories';
import { apiUrl } from '../services/apiBase';
import './FantasyRiskPage.css';

/**
 * Fantasy Risk, the board only.
 *
 * A prototype for a Risk-style league format: the 32 NFL teams are the
 * territories, the 8 divisions are the continents, and the two conferences
 * group them. Nothing is owned yet; this page exists so the format can be
 * talked about with the board in front of everyone.
 */

type Focus = { kind: 'all' } | { kind: 'conference'; conference: Conference } | { kind: 'division'; key: string };

const LOGO = 30;

const logoUrl = (abbr: string) => apiUrl(`/api/img/logo/${abbr.toLowerCase()}`);

function placed(t: Territory) {
  const [x, y] = project(t.lon, t.lat);
  const [dx, dy] = t.nudge ?? [0, 0];
  return { home: [x, y] as const, at: [x + dx, y + dy] as const };
}

function inFocus(t: Territory, focus: Focus) {
  if (focus.kind === 'all') return true;
  if (focus.kind === 'conference') return t.conference === focus.conference;
  return divisionKey(t) === focus.key;
}

/** The four teams of a division joined in a loop, ordered round their centre so the lines never cross. */
function divisionLoop(teams: Territory[]) {
  const pts = teams.map((t) => placed(t).at);
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const ordered = [...pts].sort(
    (a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx),
  );
  return ordered.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ') + ' Z';
}

const outlinePath =
  US_OUTLINE.map(([lon, lat], i) => {
    const [x, y] = project(lon, lat);
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ') + ' Z';

export function FantasyRiskPage() {
  const [focus, setFocus] = useState<Focus>({ kind: 'all' });

  const focusedDivision = focus.kind === 'division' ? focus.key : null;
  const loop = useMemo(() => {
    if (!focusedDivision) return null;
    return divisionLoop(TERRITORIES.filter((t) => divisionKey(t) === focusedDivision));
  }, [focusedDivision]);

  const toggleDivision = (key: string) =>
    setFocus((f) => (f.kind === 'division' && f.key === key ? { kind: 'all' } : { kind: 'division', key }));

  const isActive = (f: Focus) =>
    (f.kind === 'all' && focus.kind === 'all') ||
    (f.kind === 'conference' && focus.kind === 'conference' && f.conference === focus.conference) ||
    (f.kind === 'division' && focus.kind === 'division' && f.key === focus.key);

  return (
    <div className="risk-page">
      <header className="risk-page__head">
        <p className="risk-page__eyebrow">Labs prototype</p>
        <h1 className="risk-page__title">Fantasy Risk</h1>
        <p className="risk-page__lede">
          The board: 32 NFL teams are the territories, the 8 divisions are the continents, and the
          two conferences split the map. Pick a division or conference to see it on the map.
        </p>
      </header>

      <div className="risk-page__filters" role="group" aria-label="Show on the map">
        <button
          aria-pressed={isActive({ kind: 'all' })}
          className="risk-chip"
          onClick={() => setFocus({ kind: 'all' })}
          type="button"
        >
          All 32
        </button>
        {CONFERENCES.map((c) => (
          <button
            aria-pressed={isActive({ kind: 'conference', conference: c })}
            className="risk-chip"
            key={c}
            onClick={() =>
              setFocus((f) =>
                f.kind === 'conference' && f.conference === c ? { kind: 'all' } : { kind: 'conference', conference: c },
              )
            }
            type="button"
          >
            {c}
          </button>
        ))}
      </div>

      <figure className="risk-map">
        <svg
          aria-label="Map of the 32 NFL territories"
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
          {loop ? <path className="risk-map__loop" d={loop} /> : null}
          {TERRITORIES.map((t) => {
            const { home, at } = placed(t);
            const on = inFocus(t, focus);
            const nudged = Boolean(t.nudge);
            return (
              <g
                className={`risk-node risk-node--${t.conference.toLowerCase()}${on ? '' : ' risk-node--dim'}${
                  focusedDivision && on ? ' risk-node--focus' : ''
                }`}
                key={t.abbr}
                onClick={() => toggleDivision(divisionKey(t))}
              >
                <title>{`${t.city} ${t.name} (${divisionKey(t)})`}</title>
                {nudged ? (
                  <>
                    <line className="risk-node__leader" x1={home[0]} x2={at[0]} y1={home[1]} y2={at[1]} />
                    <circle className="risk-node__home" cx={home[0]} cy={home[1]} r={2.5} />
                  </>
                ) : null}
                <circle className="risk-node__disc" cx={at[0]} cy={at[1]} r={LOGO / 2 + 3} />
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
        </svg>
        <figcaption className="risk-map__legend">
          <span className="risk-legend risk-legend--afc">AFC ring</span>
          <span className="risk-legend risk-legend--nfc">NFC ring</span>
          <span className="risk-map__hint">Tap a team to outline its division.</span>
        </figcaption>
      </figure>

      <section className="risk-divisions" aria-label="Conferences and divisions">
        {CONFERENCES.map((c) => (
          <div className="risk-conf" key={c}>
            <h2 className="risk-conf__title">{c}</h2>
            <div className="risk-conf__grid">
              {DIVISIONS.map((d) => {
                const key = `${c} ${d}`;
                const teams = TERRITORIES.filter((t) => t.conference === c && t.division === d);
                return (
                  <button
                    aria-pressed={isActive({ kind: 'division', key })}
                    className="risk-div"
                    key={key}
                    onClick={() => toggleDivision(key)}
                    type="button"
                  >
                    <span className="risk-div__name">{key}</span>
                    <ul className="risk-div__teams">
                      {teams.map((t) => (
                        <li className="risk-div__team" key={t.abbr}>
                          <img alt="" height={22} loading="lazy" src={logoUrl(t.abbr)} width={22} />
                          <span>
                            {t.city} {t.name}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
