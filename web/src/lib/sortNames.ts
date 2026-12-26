// SPDX-License-Identifier: AGPL-3.0-only
/** A–Z by name for pickers: case does not matter and numbers sort as numbers (worker-2 before worker-10). */
const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

export const compareNames = (a: string, b: string): number => collator.compare(a, b);

/** A sorted copy; the list passed in is left as it was. */
export const sortNames = (names: readonly string[]): string[] => [...names].sort(compareNames);

/** A sorted copy of objects, by the name `key` gives each. */
export const sortBy = <T,>(items: readonly T[], key: (item: T) => string): T[] => [...items].sort((a, b) => compareNames(key(a), key(b)));
