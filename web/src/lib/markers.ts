// Deploy markers on a chart. SPDX-License-Identifier: AGPL-3.0-only

export interface ChartMarker {
  /** The bucket it falls in. */
  index: number;
  label: string;
  tone?: 'critical' | 'muted';
}

/** Deploys named in one marker at most; the table below the charts lists them all. */
const NAMED = 3;

/** One marker per bucket. Several deploys in one hour (or day) are drawn as one line that names them. */
export function mergeMarkers(markers: ChartMarker[]): ChartMarker[] {
  const byIndex = new Map<number, ChartMarker[]>();
  for (const m of markers) byIndex.set(m.index, [...(byIndex.get(m.index) ?? []), m]);
  return [...byIndex].map(([index, list]) => list.length === 1 ? list[0] : {
    index,
    label: list.slice(0, NAMED).map((m) => m.label).join('; ') + (list.length > NAMED ? `; and ${list.length - NAMED} more` : ''),
    tone: list.some((m) => m.tone === 'critical') ? 'critical' : list[0].tone,
  });
}
