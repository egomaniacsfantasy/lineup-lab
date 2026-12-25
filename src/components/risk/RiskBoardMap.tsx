import { MAP_H, MAP_W, TERRITORIES, US_OUTLINE, project, type Territory } from '../../data/nflTerritories';
import { RISK_REGIONS, TERRITORY_SHAPES } from '../../data/riskMap';
import { apiUrl } from '../../services/apiBase';

/**
 * The Fantasy Risk board as a plain map: territories, region outlines, team
 * logos and region names. The caller decides how each territory looks
 * (owned, available, yours) and what a tap does, so the draft and the game can
 * share one board.
 */

const LOGO = 26;
const logoUrl = (abbr: string) => apiUrl(`/api/img/logo/${abbr.toLowerCase()}`);

function placed(t: Territory) {
  const [x, y] = project(t.lon, t.lat);
  const [dx, dy] = t.nudge ?? [0, 0];
  return { home: [x, y] as const, at: [x + dx, y + dy] as const };
}

const outlinePath =
  US_OUTLINE.map(([lon, lat], i) => {
    const [x, y] = project(lon, lat);
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ') + ' Z';

export interface TerritoryLook {
  /** Extra class on the territory shape, e.g. owned by you. */
  className?: string;
  /** Short owner tag drawn on the logo, e.g. "YOU" or "3". */
  badge?: string;
  badgeMine?: boolean;
  /** Owner colour for the badge. */
  badgeColor?: string;
  /** Owner colour for the land (a CSS colour). */
  fill?: string;
  /** Faded: not pickable right now. */
  dim?: boolean;
}

export interface RegionHolder {
  name: string;
  color: string;
}

const PLACED = new Map(TERRITORIES.map((t) => [t.abbr, placed(t).at]));

export interface BoardLine {
  from: string;
  to: string;
  hot?: boolean;
}

export function RiskBoardMap({
  look,
  onTap,
  regionValue,
  lines = [],
  regionHolder,
}: {
  look: (abbr: string) => TerritoryLook;
  onTap?: (abbr: string) => void;
  regionValue: (regionId: string) => number;
  /** Attack lines between two territories' logos. */
  lines?: BoardLine[];
  /** Who holds each region whole, if anyone: outlined and named on the map. */
  regionHolder?: (regionId: string) => RegionHolder | null;
}) {
  return (
    <svg
      aria-label="Fantasy Risk board"
      className="risk-map__svg"
      role="img"
      viewBox={`0 0 ${MAP_W} ${MAP_H}`}
    >
      <defs>
        <clipPath id="risk-board-logo-clip" clipPathUnits="objectBoundingBox">
          <circle cx="0.5" cy="0.5" r="0.5" />
        </clipPath>
      </defs>
      <path className="risk-map__land" d={outlinePath} />
      {TERRITORIES.map((t) => {
        const l = look(t.abbr);
        return (
          <path
            className={`risk-terr risk-terr--s1 ${l.className ?? ''}${l.dim ? ' risk-terr--dim' : ''}`}
            d={TERRITORY_SHAPES[t.abbr]}
            key={t.abbr}
            onClick={onTap ? () => onTap(t.abbr) : undefined}
            style={l.fill ? { fill: l.fill } : undefined}
          />
        );
      })}
      {RISK_REGIONS.map((r) => (
        <path className="risk-region" d={r.shape} key={r.id} />
      ))}
      {regionHolder
        ? RISK_REGIONS.map((r) => {
            const h = regionHolder(r.id);
            return h ? (
              <path className="risk-region risk-region--held" d={r.shape} key={`held-${r.id}`} style={{ stroke: h.color }} />
            ) : null;
          })
        : null}
      {lines.map((l) => {
        const a = PLACED.get(l.from);
        const b = PLACED.get(l.to);
        if (!a || !b) return null;
        return (
          <line
            className={`risk-line ${l.hot ? 'risk-line--hot' : 'risk-line--quiet risk-line--attack'}`}
            key={`${l.from}-${l.to}`}
            x1={a[0]}
            x2={b[0]}
            y1={a[1]}
            y2={b[1]}
          />
        );
      })}
      {TERRITORIES.map((t) => {
        const l = look(t.abbr);
        const { home, at } = placed(t);
        return (
          <g
            className={`risk-node${l.dim ? ' risk-node--dim' : ''}${l.badgeMine ? ' risk-node--focus' : ''}`}
            key={t.abbr}
            onClick={onTap ? () => onTap(t.abbr) : undefined}
          >
            <title>{`${t.city} ${t.name}`}</title>
            {t.nudge ? (
              <>
                <line className="risk-node__leader" x1={home[0]} x2={at[0]} y1={home[1]} y2={at[1]} />
                <circle className="risk-node__home" cx={home[0]} cy={home[1]} r={2} />
              </>
            ) : null}
            <circle className="risk-node__disc" cx={at[0]} cy={at[1]} r={LOGO / 2 + 2.5} />
            <image
              clipPath="url(#risk-board-logo-clip)"
              height={LOGO}
              href={logoUrl(t.abbr)}
              width={LOGO}
              x={at[0] - LOGO / 2}
              y={at[1] - LOGO / 2}
            />
            {l.badge ? (
              <g className={`risk-badge${l.badgeMine ? ' risk-badge--mine' : ''}`}>
                <rect
                  style={l.badgeColor && !l.badgeMine ? { fill: l.badgeColor } : undefined}
                  height={13}
                  rx={6.5}
                  width={l.badge.length * 6 + 8}
                  x={at[0] + 8}
                  y={at[1] - 20}
                />
                <text style={l.badgeColor && !l.badgeMine ? { fill: '#111' } : undefined} x={at[0] + 12} y={at[1] - 10.5}>
                  {l.badge}
                </text>
              </g>
            ) : null}
          </g>
        );
      })}
      {RISK_REGIONS.map((r) => (
        <g className="risk-label risk-label--static" key={r.id}>
          <text x={r.label[0]} y={r.label[1] - 4}>
            {r.name.toUpperCase()}
          </text>
          <text className="risk-label__value" x={r.label[0]} y={r.label[1] + 9}>
            {`Trades ${regionValue(r.id)}`}
          </text>
          {regionHolder?.(r.id) ? (
            <text className="risk-label__held" style={{ fill: regionHolder(r.id)?.color }} x={r.label[0]} y={r.label[1] + 22}>
              {(regionHolder(r.id)?.name ?? '').toUpperCase()}
            </text>
          ) : null}
        </g>
      ))}
    </svg>
  );
}
