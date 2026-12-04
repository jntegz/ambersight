// Counts D1 rows read and written in one invocation, for the Self-cost panel, and notes where D1 ran.
// Wraps a D1Database so every statement result's meta is added up; behaviour is unchanged.
// SPDX-License-Identifier: AGPL-3.0-only

export interface Meter {
  rowsRead: number;
  rowsWritten: number;
  queries: number;
  /** Time spent waiting for D1, mostly the way there and back. Calls made together are added up. */
  ms: number;
  /** The quickest single call; null before the first one. */
  fastestMs: number | null;
  /** The region that answered, such as "WEUR"; null in local development. */
  region: string | null;
}

type Meta = { rows_read?: number; rows_written?: number; served_by_region?: string } | undefined;

export function metered(db: D1Database): { db: D1Database; meter: Meter } {
  const meter: Meter = { rowsRead: 0, rowsWritten: 0, queries: 0, ms: 0, fastestMs: null, region: null };
  const timed = async <T>(run: () => Promise<T>): Promise<T> => {
    const start = Date.now();
    try {
      return await run();
    } finally {
      const took = Date.now() - start;
      meter.ms += took;
      meter.fastestMs = Math.min(meter.fastestMs ?? took, took);
    }
  };
  // `queries` counts calls the way D1's per-invocation limit does: a db.batch() is one query,
  // however many statements it holds (d1/platform/limits, "Batch limits").
  const add = (meta: Meta, count = true) => {
    if (count) meter.queries++;
    meter.rowsRead += meta?.rows_read ?? 0;
    meter.rowsWritten += meta?.rows_written ?? 0;
    meter.region = meta?.served_by_region ?? meter.region;
  };

  const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === 'bind') return (...args: unknown[]) => wrapStmt(target.bind(...args));
        if (prop === 'all' || prop === 'run') {
          return async () => {
            const r = await timed(() => (target[prop] as () => Promise<D1Result>).call(target));
            add(r.meta as Meta);
            return r;
          };
        }
        if (prop === 'first') {
          return async (col?: string) => {
            const r = await timed(() => target.all<Record<string, unknown>>());
            add(r.meta as Meta);
            const row = r.results[0] ?? null;
            return col ? (row?.[col] ?? null) : row;
          };
        }
        if (prop === '__inner') return target;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') return (sql: string) => wrapStmt(target.prepare(sql));
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          const inner = stmts.map((s) => ((s as unknown as { __inner?: D1PreparedStatement }).__inner ?? s));
          const results = await timed(() => target.batch(inner));
          meter.queries++;
          for (const r of results) add(r.meta as Meta, false);
          return results;
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: proxy, meter };
}
