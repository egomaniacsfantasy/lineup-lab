/**
 * Fantasy Risk board: the 32 NFL teams as territories.
 *
 * Conferences and divisions are the real 2026 alignment. lon/lat is the home
 * stadium, used to place each team on the map. nudge is a pixel offset for
 * teams that would sit on top of a neighbour (the two LA and the two New York
 * teams share a stadium); the map draws a short leader line back to the real
 * spot when a team is nudged.
 */

export type Conference = 'AFC' | 'NFC';
export type DivisionName = 'East' | 'North' | 'South' | 'West';

export interface Territory {
  /** Matches the logo proxy (Sleeper abbreviations). */
  abbr: string;
  city: string;
  name: string;
  conference: Conference;
  division: DivisionName;
  lon: number;
  lat: number;
  nudge?: [number, number];
}

export const TERRITORIES: Territory[] = [
  // AFC East
  { abbr: 'BUF', city: 'Buffalo', name: 'Bills', conference: 'AFC', division: 'East', lon: -78.79, lat: 42.77 },
  { abbr: 'MIA', city: 'Miami', name: 'Dolphins', conference: 'AFC', division: 'East', lon: -80.24, lat: 25.96 },
  { abbr: 'NE', city: 'New England', name: 'Patriots', conference: 'AFC', division: 'East', lon: -71.26, lat: 42.09 },
  { abbr: 'NYJ', city: 'New York', name: 'Jets', conference: 'AFC', division: 'East', lon: -74.07, lat: 40.81, nudge: [30, 16] },
  // AFC North
  { abbr: 'BAL', city: 'Baltimore', name: 'Ravens', conference: 'AFC', division: 'North', lon: -76.62, lat: 39.28, nudge: [-16, -4] },
  { abbr: 'CIN', city: 'Cincinnati', name: 'Bengals', conference: 'AFC', division: 'North', lon: -84.52, lat: 39.1, nudge: [6, 6] },
  { abbr: 'CLE', city: 'Cleveland', name: 'Browns', conference: 'AFC', division: 'North', lon: -81.7, lat: 41.51, nudge: [0, -2] },
  { abbr: 'PIT', city: 'Pittsburgh', name: 'Steelers', conference: 'AFC', division: 'North', lon: -80.02, lat: 40.45, nudge: [8, 8] },
  // AFC South
  { abbr: 'HOU', city: 'Houston', name: 'Texans', conference: 'AFC', division: 'South', lon: -95.41, lat: 29.68 },
  { abbr: 'IND', city: 'Indianapolis', name: 'Colts', conference: 'AFC', division: 'South', lon: -86.16, lat: 39.76, nudge: [-10, -4] },
  { abbr: 'JAX', city: 'Jacksonville', name: 'Jaguars', conference: 'AFC', division: 'South', lon: -81.64, lat: 30.32 },
  { abbr: 'TEN', city: 'Tennessee', name: 'Titans', conference: 'AFC', division: 'South', lon: -86.77, lat: 36.17 },
  // AFC West
  { abbr: 'DEN', city: 'Denver', name: 'Broncos', conference: 'AFC', division: 'West', lon: -105.02, lat: 39.74 },
  { abbr: 'KC', city: 'Kansas City', name: 'Chiefs', conference: 'AFC', division: 'West', lon: -94.48, lat: 39.05 },
  { abbr: 'LV', city: 'Las Vegas', name: 'Raiders', conference: 'AFC', division: 'West', lon: -115.18, lat: 36.09 },
  { abbr: 'LAC', city: 'Los Angeles', name: 'Chargers', conference: 'AFC', division: 'West', lon: -118.34, lat: 33.95, nudge: [14, 22] },
  // NFC East
  { abbr: 'DAL', city: 'Dallas', name: 'Cowboys', conference: 'NFC', division: 'East', lon: -97.09, lat: 32.75 },
  { abbr: 'NYG', city: 'New York', name: 'Giants', conference: 'NFC', division: 'East', lon: -74.07, lat: 40.81, nudge: [0, -26] },
  { abbr: 'PHI', city: 'Philadelphia', name: 'Eagles', conference: 'NFC', division: 'East', lon: -75.17, lat: 39.9 },
  { abbr: 'WAS', city: 'Washington', name: 'Commanders', conference: 'NFC', division: 'East', lon: -76.86, lat: 38.91, nudge: [-6, 30] },
  // NFC North
  { abbr: 'CHI', city: 'Chicago', name: 'Bears', conference: 'NFC', division: 'North', lon: -87.62, lat: 41.86 },
  { abbr: 'DET', city: 'Detroit', name: 'Lions', conference: 'NFC', division: 'North', lon: -83.05, lat: 42.34, nudge: [-14, -12] },
  { abbr: 'GB', city: 'Green Bay', name: 'Packers', conference: 'NFC', division: 'North', lon: -88.06, lat: 44.5 },
  { abbr: 'MIN', city: 'Minnesota', name: 'Vikings', conference: 'NFC', division: 'North', lon: -93.26, lat: 44.97 },
  // NFC South
  { abbr: 'ATL', city: 'Atlanta', name: 'Falcons', conference: 'NFC', division: 'South', lon: -84.4, lat: 33.76 },
  { abbr: 'CAR', city: 'Carolina', name: 'Panthers', conference: 'NFC', division: 'South', lon: -80.85, lat: 35.23 },
  { abbr: 'NO', city: 'New Orleans', name: 'Saints', conference: 'NFC', division: 'South', lon: -90.08, lat: 29.95 },
  { abbr: 'TB', city: 'Tampa Bay', name: 'Buccaneers', conference: 'NFC', division: 'South', lon: -82.5, lat: 27.98 },
  // NFC West
  { abbr: 'ARI', city: 'Arizona', name: 'Cardinals', conference: 'NFC', division: 'West', lon: -112.26, lat: 33.53 },
  { abbr: 'LAR', city: 'Los Angeles', name: 'Rams', conference: 'NFC', division: 'West', lon: -118.34, lat: 33.95, nudge: [-22, -14] },
  { abbr: 'SF', city: 'San Francisco', name: '49ers', conference: 'NFC', division: 'West', lon: -121.97, lat: 37.4 },
  { abbr: 'SEA', city: 'Seattle', name: 'Seahawks', conference: 'NFC', division: 'West', lon: -122.33, lat: 47.6 },
];

export const CONFERENCES: Conference[] = ['AFC', 'NFC'];
export const DIVISIONS: DivisionName[] = ['East', 'North', 'South', 'West'];

export const divisionKey = (t: Pick<Territory, 'conference' | 'division'>) =>
  `${t.conference} ${t.division}`;

/**
 * Lower 48 outline, simplified to the shape a board game needs. Lon/lat pairs,
 * drawn through the same projection as the teams so the two always line up.
 */
export const US_OUTLINE: Array<[number, number]> = [
  [-124.7, 48.4], [-123.0, 49.0], [-95.2, 49.0], [-89.6, 48.0], [-84.8, 46.5],
  [-83.5, 46.1], [-82.5, 45.3], [-82.1, 43.0], [-83.1, 42.0], [-80.5, 42.4],
  [-79.0, 42.9], [-79.2, 43.4], [-76.5, 43.6], [-75.0, 44.9], [-71.5, 45.0],
  [-70.0, 46.7], [-69.2, 47.4], [-67.8, 47.1], [-67.8, 45.7], [-67.0, 44.8],
  [-68.8, 44.3], [-70.2, 43.6], [-70.8, 42.9], [-70.6, 42.0], [-70.0, 41.8],
  [-71.4, 41.4], [-73.7, 40.9], [-74.0, 40.5], [-74.0, 39.6], [-74.9, 38.9],
  [-75.1, 38.4], [-76.0, 36.9], [-75.5, 35.3], [-76.5, 34.7], [-77.9, 33.9],
  [-79.2, 33.2], [-80.9, 32.0], [-81.4, 30.7], [-81.0, 29.2], [-80.1, 26.9],
  [-80.1, 25.8], [-80.4, 25.2], [-81.1, 25.2], [-81.8, 26.1], [-82.7, 27.7],
  [-82.7, 29.0], [-84.0, 30.1], [-85.4, 29.7], [-86.5, 30.4], [-88.1, 30.4],
  [-89.6, 30.2], [-89.4, 29.2], [-90.5, 29.1], [-91.8, 29.5], [-93.8, 29.7],
  [-94.8, 29.3], [-96.6, 28.0], [-97.4, 26.8], [-97.2, 25.9], [-99.1, 26.4],
  [-99.5, 27.5], [-101.4, 29.8], [-103.1, 28.9], [-104.5, 29.6], [-106.5, 31.8],
  [-108.2, 31.8], [-108.2, 31.3], [-111.1, 31.3], [-114.8, 32.5], [-117.1, 32.5],
  [-118.4, 33.7], [-120.6, 34.6], [-121.9, 36.6], [-122.5, 37.8], [-123.8, 39.8],
  [-124.2, 41.8], [-124.5, 43.0], [-124.0, 46.3],
];

/** Board size in SVG units. */
export const MAP_W = 1000;
export const MAP_H = 600;

const LON_MIN = -125.5;
const LON_MAX = -66.0;
const LAT_MIN = 24.0;
const LAT_MAX = 49.8;
const PAD = 24;

/** Equirectangular, squeezed by cos(38 deg) so the country is not stretched wide. */
export function project(lon: number, lat: number): [number, number] {
  const kx = Math.cos((38 * Math.PI) / 180);
  const spanX = (LON_MAX - LON_MIN) * kx;
  const spanY = LAT_MAX - LAT_MIN;
  const scale = Math.min((MAP_W - 2 * PAD) / spanX, (MAP_H - 2 * PAD) / spanY);
  const offX = (MAP_W - spanX * scale) / 2;
  const offY = (MAP_H - spanY * scale) / 2;
  return [offX + (lon - LON_MIN) * kx * scale, offY + (LAT_MAX - lat) * scale];
}
