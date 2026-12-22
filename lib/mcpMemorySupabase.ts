import type { SupabaseClient } from "@supabase/supabase-js";

export type MemoryRow = Record<string, unknown>;

export type MemoryError = {
  message: string;
  code?: string;
  details?: string | null;
};

type MemoryResult = { data: unknown; error: MemoryError | null };

type QueryMode = "many" | "single" | "maybe";

function compareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "boolean" && typeof right === "boolean") return Number(left) - Number(right);
  if (left == null) return -1;
  if (right == null) return 1;
  return String(left).localeCompare(String(right));
}

class MemoryQuery implements PromiseLike<MemoryResult> {
  action: "select" | "insert" | "update" = "select";
  filters: Array<(row: MemoryRow) => boolean> = [];
  orders: Array<{ column: string; ascending: boolean }> = [];
  max: number | null = null;
  write: MemoryRow | null = null;
  mode: QueryMode = "many";
  pending: Promise<MemoryResult> | null = null;
  tables: Map<string, MemoryRow[]>;
  insertFailures: Map<string, MemoryError[]>;
  table: string;

  constructor(tables: Map<string, MemoryRow[]>, insertFailures: Map<string, MemoryError[]>, table: string) {
    this.tables = tables;
    this.insertFailures = insertFailures;
    this.table = table;
  }

  select() {
    return this;
  }

  insert(row: MemoryRow) {
    this.action = "insert";
    this.write = { ...row };
    return this;
  }

  update(row: MemoryRow) {
    this.action = "update";
    this.write = { ...row };
    return this;
  }

  delete(): never {
    throw new Error("Refusing to delete rows from the MCP memory supabase.");
  }

  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  in(column: string, values: readonly unknown[]) {
    const allowed = new Set(values);
    this.filters.push((row) => allowed.has(row[column]));
    return this;
  }

  order(column: string, options?: { ascending?: boolean }) {
    this.orders.push({ column, ascending: options?.ascending !== false });
    return this;
  }

  limit(count: number) {
    this.max = count;
    return this;
  }

  maybeSingle() {
    this.mode = "maybe";
    return this;
  }

  single() {
    this.mode = "single";
    return this;
  }

  then<TResult1 = MemoryResult, TResult2 = never>(
    onfulfilled?: ((value: MemoryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  execute(): Promise<MemoryResult> {
    if (!this.pending) this.pending = Promise.resolve(this.run());
    return this.pending;
  }

  tableRows(): MemoryRow[] {
    const existing = this.tables.get(this.table);
    if (existing) return existing;
    const created: MemoryRow[] = [];
    this.tables.set(this.table, created);
    return created;
  }

  matched(rows: MemoryRow[]): MemoryRow[] {
    return rows.filter((row) => this.filters.every((filter) => filter(row)));
  }

  sorted(rows: MemoryRow[]): MemoryRow[] {
    if (this.orders.length === 0) return rows;
    return [...rows].sort((left, right) => {
      for (const order of this.orders) {
        const compared = compareValues(left[order.column], right[order.column]);
        if (compared !== 0) return order.ascending ? compared : -compared;
      }
      return 0;
    });
  }

  finish(rows: MemoryRow[]): MemoryResult {
    const limited = this.max == null ? rows : rows.slice(0, this.max);
    if (this.mode === "many") return { data: limited, error: null };
    if (limited.length === 1) return { data: limited[0], error: null };
    if (this.mode === "maybe" && limited.length === 0) return { data: null, error: null };
    return {
      data: null,
      error: {
        code: "PGRST116",
        message: limited.length === 0 ? "No rows found." : "Multiple rows returned.",
      },
    };
  }

  moodboardLinkClash(row: MemoryRow, ignore?: MemoryRow): MemoryError | null {
    if (this.table !== "notes") return null;
    const moodboardId = row.moodboard_id;
    if (typeof moodboardId !== "string" || !moodboardId) return null;
    const clash = this.tableRows().find((existing) => existing !== ignore && existing.moodboard_id === moodboardId);
    if (!clash) return null;
    return {
      code: "23505",
      message: 'duplicate key value violates unique constraint "notes_moodboard_id_unique"',
    };
  }

  run(): MemoryResult {
    const table = this.tableRows();

    if (this.action === "insert") {
      const queued = this.insertFailures.get(this.table)?.shift();
      if (queued) return { data: null, error: queued };
      const row: MemoryRow = { ...(this.write ?? {}) };
      if (typeof row.id !== "string" || !row.id.trim()) {
        row.id = `${this.table}-${table.length + 1}`;
      }
      const clash = this.moodboardLinkClash(row);
      if (clash) return { data: null, error: clash };
      table.push(row);
      return this.finish([row]);
    }

    const matches = this.matched(table);
    if (this.action === "update") {
      const patch = this.write ?? {};
      for (const row of matches) {
        const next = { ...row, ...patch };
        const clash = this.moodboardLinkClash(next, row);
        if (clash) return { data: null, error: clash };
      }
      for (const row of matches) Object.assign(row, patch);
      return this.finish(matches);
    }

    return this.finish(this.sorted(matches));
  }
}

export function createMemorySupabase(seed?: Record<string, MemoryRow[]>) {
  const tables = new Map<string, MemoryRow[]>();
  for (const [table, rows] of Object.entries(seed ?? {})) {
    tables.set(
      table,
      rows.map((row) => structuredClone(row))
    );
  }
  const insertFailures = new Map<string, MemoryError[]>();

  return {
    supabase: {
      from(table: string) {
        return new MemoryQuery(tables, insertFailures, table);
      },
    } as unknown as SupabaseClient,
    rows(table: string): MemoryRow[] {
      return tables.get(table) ?? [];
    },
    failNextInsert(table: string, error: MemoryError) {
      const queued = insertFailures.get(table) ?? [];
      queued.push(error);
      insertFailures.set(table, queued);
    },
  };
}
