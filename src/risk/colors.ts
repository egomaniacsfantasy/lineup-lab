/**
 * Fantasy Risk game-piece colours.
 *
 * An exception to the site's colour rule (amber = you, green/red = money),
 * confined to the Fantasy Risk pages at the user's request: on a 12-team
 * board, telling owners apart by a number alone is unreadable. You stay
 * amber; every AI gets its own hue; open (unowned) land is red. None of these
 * hues means money here.
 */
import type { RegionHolder, TerritoryLook } from '../components/risk/RiskBoardMap';
import { RISK_REGIONS } from '../data/riskMap';
import { USER_TEAM } from './engine';

const AI_COLORS = [
  '', // team 0 is you (amber)
  '#5b8def', // blue
  '#2bb3a3', // teal
  '#a974d6', // purple
  '#e07ab8', // pink
  '#d4c14a', // yellow
  '#b08560', // brown
  '#4fc3f7', // sky
  '#9ccc3c', // lime
  '#7986cb', // indigo
  '#c0c7d1', // silver
  '#86735a', // olive
];

export const teamColor = (team: number) =>
  team === USER_TEAM ? 'var(--amber)' : AI_COLORS[team] ?? '#999999';

/** For the map: who holds each region whole, labelled in their colour. */
export function regionHolders(owner: Map<string, number>) {
  return (id: string): RegionHolder | null => {
    const r = RISK_REGIONS.find((x) => x.id === id);
    if (!r) return null;
    const o = owner.get(r.teams[0]);
    if (o === undefined || !r.teams.every((t) => owner.get(t) === o)) return null;
    return { name: o === USER_TEAM ? 'You hold it' : `AI ${o} holds it`, color: teamColor(o) };
  };
}

/** How a territory looks given its owner (undefined = open). */
export function ownerLook(o: number | undefined): TerritoryLook {
  if (o === undefined) return { className: 'risk-terr--open' };
  return {
    fill: `color-mix(in srgb, ${teamColor(o)} ${o === USER_TEAM ? 60 : 55}%, var(--bg-inset))`,
    badge: o === USER_TEAM ? 'YOU' : String(o),
    badgeMine: o === USER_TEAM,
    badgeColor: teamColor(o),
  };
}
