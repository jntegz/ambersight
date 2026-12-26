// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A page that is downloaded when it is first opened. Once it is here it stays, so opening it again
 * shows it at once. `failed` after a download that did not work: most often a new version was
 * deployed while this tab was open and the old file is gone, which only a reload solves.
 */
export function lazyPage<T>(get: () => Promise<{ default: T }>) {
  let page = $state.raw<T | null>(null);
  let failed = $state(false);
  let asked = false;
  return {
    get page() { return page; },
    get failed() { return failed; },
    load() {
      if (asked) return;
      asked = true;
      get().then((m) => (page = m.default), () => (failed = true));
    },
  };
}
