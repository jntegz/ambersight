// SPDX-License-Identifier: AGPL-3.0-only

/** Stretches of values without a gap, as the first and last index of each. */
export function runs(values: (number | null | undefined)[], from = 0, to = values.length): [number, number][] {
  const out: [number, number][] = [];
  for (let i = Math.max(0, from); i < to; i++) {
    if (values[i] == null) continue;
    const last = out.at(-1);
    if (last && last[1] === i - 1) last[1] = i;
    else out.push([i, i]);
  }
  return out;
}

type Scale = (v: number) => number;
const points = (values: (number | null)[], [a, b]: [number, number], x: Scale, y: Scale) =>
  Array.from({ length: b - a + 1 }, (_, k) => `${k ? 'L' : 'M'}${x(a + k).toFixed(1)} ${y(values[a + k]!).toFixed(1)}`).join('');

/** The line. A value with no neighbour gets a zero-length stroke, which round caps draw as a dot; a bare move draws nothing. */
export const linePath = (values: (number | null)[], x: Scale, y: Scale, from = 0, to = values.length): string =>
  runs(values, from, to).map((r) => points(values, r, x, y) + (r[0] === r[1] ? 'h0' : '')).join('');

/** The area under it: each stretch goes down to the axis at its own ends, so nothing is filled across a gap. */
export const areaPath = (values: (number | null)[], x: Scale, y: Scale): string =>
  runs(values).filter(([a, b]) => b > a).map((r) => `${points(values, r, x, y)}L${x(r[1]).toFixed(1)} ${y(0).toFixed(1)}L${x(r[0]).toFixed(1)} ${y(0).toFixed(1)}Z`).join('');
