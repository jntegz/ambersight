// Where the D1 database runs, and whether that is near the person who opens the dashboard. D1 runs in
// one region for good, and every page waits for the way there and back, so the setup wizard checks it
// while the database is still empty.
// SPDX-License-Identifier: AGPL-3.0-only

/** Every region D1 runs in, as it reports them. The location hint is the same code in lower case. */
export const DB_REGIONS = {
  WEUR: 'Western Europe',
  EEUR: 'Eastern Europe',
  ENAM: 'Eastern North America',
  WNAM: 'Western North America',
  APAC: 'Asia-Pacific',
  OC: 'Oceania',
} as const;
export type DbRegion = keyof typeof DB_REGIONS;

export interface DatabasePlace {
  region: DbRegion;
  /** The fastest call of this request, in milliseconds: the way there and back, and little else. */
  ms: number;
  /** The region to try from where this visitor is; null when Cloudflare does not say where that is. */
  suggested: DbRegion | null;
  /** Slow, and another region should be closer. */
  far: boolean;
}

/** Within a continent a call takes less than this. Between Europe and North America it takes more. */
export const FAR_MS = 80;

/**
 * The region to try for a visitor, from the rough location Cloudflare adds to a request. D1 does not
 * run in South America, Africa or the Middle East; they get the region their cables mostly lead to.
 */
export function nearestRegion(at: { continent?: unknown; longitude?: unknown } | null | undefined): DbRegion | null {
  const lon = at?.longitude == null || at.longitude === '' ? NaN : Number(at.longitude);
  switch (at?.continent) {
    case 'EU': return lon >= 20 ? 'EEUR' : 'WEUR';
    case 'NA': return lon < -100 ? 'WNAM' : 'ENAM';
    case 'SA': return 'ENAM';
    case 'AF': return 'WEUR';
    case 'AS': return lon < 60 ? 'EEUR' : 'APAC';
    case 'OC': return 'OC';
    default: return null;
  }
}

/** Null when D1 did not say where it ran, as in local development. */
export function databasePlace(meter: { region: string | null; fastestMs: number | null } | undefined, at: Parameters<typeof nearestRegion>[0]): DatabasePlace | null {
  const region = meter?.region?.toUpperCase();
  if (!region || !Object.hasOwn(DB_REGIONS, region) || meter!.fastestMs === null) return null;
  const ms = Math.round(meter!.fastestMs);
  const suggested = nearestRegion(at);
  return { region: region as DbRegion, ms, suggested, far: ms >= FAR_MS && suggested !== null && suggested !== region };
}
