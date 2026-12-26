// SPDX-License-Identifier: AGPL-3.0-only

/** Rows by key, in one pass. Copying a list for every row, or filtering all rows for every key, takes the square of it. */
export function grouped<T, V = T>(rows: readonly T[], key: (row: T) => string, value: (row: T) => V = (row) => row as unknown as V): Map<string, V[]> {
  const out = new Map<string, V[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(value(r));
    else out.set(k, [value(r)]);
  }
  return out;
}
