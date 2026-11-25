/**
 * Minimal chainable fake of the supabase-js query builder for unit tests.
 *
 * Every terminal await resolves through `resolver(call)`, which receives a
 * plain description of the query (table, operation, filters, payload ...)
 * and returns `{ data, error, count? }`. Tests assert on `calls` and decide
 * the result per query — no network, no database.
 */
export interface FakeCall {
  table: string;
  op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' | 'rpc';
  columns?: string;
  filters: Array<[string, string, unknown]>;
  order: Array<[string, boolean]>;
  limit?: number;
  single?: 'single' | 'maybeSingle';
  payload?: unknown;
  options?: unknown;
}

export interface FakeResult {
  data?: unknown;
  error?: unknown;
  count?: number | null;
}

export type FakeResolver = (call: FakeCall) => FakeResult | Promise<FakeResult>;

export function createFakeSupabase(resolver: FakeResolver) {
  const calls: FakeCall[] = [];

  function finish(call: FakeCall): Promise<Required<FakeResult>> {
    calls.push(call);
    return Promise.resolve(resolver(call)).then((r) => ({
      data: r.data ?? null,
      error: r.error ?? null,
      count: r.count ?? null,
    }));
  }

  function builder(table: string): any {
    const call: FakeCall = { table, op: 'select', filters: [], order: [] };
    let opSet = false;
    const b: any = {};
    const setOp = (op: FakeCall['op'], payload?: unknown, options?: unknown) => {
      call.op = op;
      call.payload = payload;
      call.options = options;
      opSet = true;
      return b;
    };
    b.select = (cols?: string, options?: unknown) => {
      call.columns = cols;
      if (!opSet) call.options = options;
      return b;
    };
    b.insert = (p: unknown, o?: unknown) => setOp('insert', p, o);
    b.update = (p: unknown, o?: unknown) => setOp('update', p, o);
    b.upsert = (p: unknown, o?: unknown) => setOp('upsert', p, o);
    b.delete = () => setOp('delete');
    for (const f of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'not', 'ilike', 'like', 'or', 'contains']) {
      b[f] = (...args: unknown[]) => {
        call.filters.push([f, String(args[0]), args.length > 2 ? args.slice(1) : args[1]]);
        return b;
      };
    }
    b.order = (col: string, o?: { ascending?: boolean }) => {
      call.order.push([col, o?.ascending !== false]);
      return b;
    };
    b.limit = (n: number) => {
      call.limit = n;
      return b;
    };
    b.range = () => b;
    b.single = () => {
      call.single = 'single';
      return finish(call);
    };
    b.maybeSingle = () => {
      call.single = 'maybeSingle';
      return finish(call);
    };
    b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => finish(call).then(res, rej);
    return b;
  }

  const client = {
    from: (table: string) => builder(table),
    rpc: (name: string, args?: unknown) =>
      finish({ table: name, op: 'rpc', filters: [], order: [], payload: args }),
  };

  return { client, calls };
}
