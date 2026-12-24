"""Generate src/data/riskMap.ts: Fantasy Risk territory shapes and borders.

Every point of the lower 48 belongs to the nearest stadium (a Voronoi map
clipped to the outline). Two teams border each other, and so can attack each
other, when their shapes share a stretch of land. Shapes are written already
projected into the board's SVG space, using the same projection as
src/data/nflTerritories.ts, so the two always line up.

Run from the repo root after changing a stadium, the outline or a region:
    python scripts/risk/generate_risk_map.py
Needs numpy and matplotlib.
"""
import json
import math
import re
from pathlib import Path as FsPath

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.path import Path

ROOT = FsPath(__file__).resolve().parents[2]
SRC = (ROOT / "src/data/nflTerritories.ts").read_text(encoding="utf-8")
OUT = ROOT / "src/data/riskMap.ts"

# Regions: grouped by US geography, not NFL alignment. value = players you
# steal while you hold the whole region, set by how hard it is to defend.
REGIONS = [
    ("pacific", "Pacific Coast", ["SEA", "SF", "LAR", "LAC"], 1),
    ("mountain", "Mountain West", ["LV", "ARI", "DEN"], 2),
    ("texas", "Texas", ["DAL", "HOU"], 1),
    ("heartland", "Heartland", ["KC", "MIN", "GB", "CHI"], 2),
    ("rustbelt", "Rust Belt", ["DET", "CLE", "IND", "CIN", "PIT"], 3),
    ("deepsouth", "Deep South", ["TEN", "ATL", "NO", "CAR"], 3),
    ("florida", "Florida", ["JAX", "TB", "MIA"], 1),
    ("midatlantic", "Mid-Atlantic", ["BAL", "WAS", "PHI"], 2),
    ("northeast", "Northeast", ["NYG", "NYJ", "NE", "BUF"], 1),
]

teams = re.findall(r"abbr: '(\w+)'.*?lon: ([-\d.]+), lat: ([-\d.]+)", SRC)
outline = [
    (float(a), float(b))
    for a, b in re.findall(
        r"\[(-[\d.]+), ([\d.]+)\]", SRC.split("US_OUTLINE")[1].split("];")[0]
    )
]
assert len(teams) == 32
assert sorted(t for r in REGIONS for t in r[2]) == sorted(t[0] for t in teams)

# Same constants as nflTerritories.ts project().
MAP_W, MAP_H, PAD = 1000, 600, 24
LON_MIN, LON_MAX, LAT_MIN, LAT_MAX = -125.5, -66.0, 24.0, 49.8
KX = math.cos(math.radians(38))
SPAN_X = (LON_MAX - LON_MIN) * KX
SPAN_Y = LAT_MAX - LAT_MIN
SCALE = min((MAP_W - 2 * PAD) / SPAN_X, (MAP_H - 2 * PAD) / SPAN_Y)
OFF_X = (MAP_W - SPAN_X * SCALE) / 2
OFF_Y = (MAP_H - SPAN_Y * SCALE) / 2


def project(lon, lat):
    return OFF_X + (lon - LON_MIN) * KX * SCALE, OFF_Y + (LAT_MAX - lat) * SCALE


# Work directly in board space so "nearest" is measured as the map shows it.
names, pts = [], []
for abbr, lon, lat in teams:
    lon, lat = float(lon), float(lat)
    # Shared stadiums: split the region down the middle so both get a shape.
    lat += {"NYG": 0.05, "NYJ": -0.05}.get(abbr, 0.0)
    lon += {"LAR": -0.05, "LAC": 0.05}.get(abbr, 0.0)
    names.append(abbr)
    pts.append(project(lon, lat))
P = np.array(pts)

land = Path([project(*p) for p in outline])
STEP = 1.0  # board units
xs = np.arange(0, MAP_W, STEP)
ys = np.arange(0, MAP_H, STEP)
gx, gy = np.meshgrid(xs, ys)
flat = np.c_[gx.ravel(), gy.ravel()]
inside = land.contains_points(flat).reshape(gx.shape)
owner = np.full(gx.shape, -1)
d = ((flat[:, None, :] - P[None, :, :]) ** 2).sum(-1)
owner[inside] = d.argmin(1).reshape(gx.shape)[inside]

# Borders: count shared cell edges; ignore pinpoint touches.
counts = {}
for a, b in ((owner[:, :-1], owner[:, 1:]), (owner[:-1, :], owner[1:, :])):
    m = (a != b) & (a >= 0) & (b >= 0)
    for i, j in zip(a[m], b[m]):
        k = tuple(sorted((names[i], names[j])))
        counts[k] = counts.get(k, 0) + 1
MIN_SHARED = 6
borders = sorted(k for k, c in counts.items() if c >= MIN_SHARED)


def rdp(points, eps):
    """Ramer-Douglas-Peucker line simplification."""
    if len(points) < 3:
        return points
    a, b = np.array(points[0]), np.array(points[-1])
    ab = b - a
    n = np.hypot(*ab) or 1e-9
    dists = [abs(np.cross(ab, np.array(p) - a)) / n for p in points[1:-1]]
    i = int(np.argmax(dists)) + 1
    if dists[i - 1] > eps:
        return rdp(points[: i + 1], eps)[:-1] + rdp(points[i:], eps)
    return [points[0], points[-1]]


def mask_path(mask):
    """SVG path for the outline(s) of a boolean grid mask."""
    fig, ax = plt.subplots()
    cs = ax.contour(xs, ys, mask.astype(float), levels=[0.5])
    parts = []
    for seg in cs.allsegs[0]:
        if len(seg) < 4:
            continue
        ring = [tuple(p) for p in seg]
        # A closed ring starts and ends on the same point, which RDP cannot
        # measure against; split it at the point farthest from the start.
        far = int(np.argmax([np.hypot(x - ring[0][0], y - ring[0][1]) for x, y in ring]))
        simple = rdp(ring[: far + 1], 0.6)[:-1] + rdp(ring[far:], 0.6)
        parts.append(
            "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in simple) + " Z"
        )
    plt.close(fig)
    return " ".join(parts)


shapes = {n: mask_path(owner == i) for i, n in enumerate(names)}
region_shapes = {}
for rid, _, members, _ in REGIONS:
    idx = [names.index(t) for t in members]
    region_shapes[rid] = mask_path(np.isin(owner, idx))

# Label spot: centre of the region's land, kept inside it.
labels = {}
for rid, _, members, _ in REGIONS:
    idx = [names.index(t) for t in members]
    yy, xx = np.nonzero(np.isin(owner, idx))
    cx, cy = xx.mean(), yy.mean()
    k = np.argmin((xx - cx) ** 2 + (yy - cy) ** 2)
    labels[rid] = [round(float(xs[xx[k]]), 1), round(float(ys[yy[k]]), 1)]

# Hand-placed where the centre lands on a team logo (board units).
LABEL_AT = {
    "texas": [440, 470],
    "deepsouth": [628, 408],
    "rustbelt": [716, 142],
    "midatlantic": [888, 306],
    "northeast": [912, 140],
    "florida": [806, 478],
    "mountain": [292, 205],
}
labels.update(LABEL_AT)

regions_js = [
    {
        "id": rid,
        "name": name,
        "teams": members,
        "value": value,
        "label": labels[rid],
        "shape": region_shapes[rid],
    }
    for rid, name, members, value in REGIONS
]

ts = f"""/* GENERATED by scripts/risk/generate_risk_map.py. Do not edit by hand:
   change the stadiums, the outline or the regions there and re-run it. */

export interface RiskRegion {{
  id: string;
  name: string;
  teams: string[];
  /** Players you steal while you hold every territory in the region. */
  value: number;
  /** Where the region's name sits on the board. */
  label: [number, number];
  /** Outline of the whole region, in board units. */
  shape: string;
}}

/** Each team's territory: every spot of land closer to its stadium than any other. */
export const TERRITORY_SHAPES: Record<string, string> = {json.dumps(shapes, indent=2)};

/** Pairs of teams whose territories touch, so either can attack the other. */
export const BORDERS: Array<[string, string]> = {json.dumps([list(b) for b in borders])};

export const RISK_REGIONS: RiskRegion[] = {json.dumps(regions_js, indent=2)};
"""
OUT.write_text(ts, encoding="utf-8", newline="\n")
print(f"wrote {OUT} | {len(borders)} borders")
