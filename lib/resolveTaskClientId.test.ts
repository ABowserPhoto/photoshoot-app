import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  attachClientIdToTaskPayload,
  resolveOrCreateClientIdForTask,
  type TaskClientLexofficeDeps,
} from "./resolveTaskClientId.ts";

type Row = Record<string, unknown> & { id?: string };

type QueryResult = { data: unknown; error: { message: string } | null };

function createMockDb(seed: Record<string, Row[]> = {}) {
  const tables = new Map<string, Row[]>();
  for (const [name, rows] of Object.entries(seed)) {
    tables.set(name, rows.map((row) => ({ ...row })));
  }

  function rowsFor(name: string): Row[] {
    let rows = tables.get(name);
    if (!rows) {
      rows = [];
      tables.set(name, rows);
    }
    return rows;
  }

  function run(state: {
    table: string;
    op: "select" | "insert" | "update" | "upsert";
    payload: Row | null;
    filters: Array<{ column: string; value: unknown }>;
    cardinality: "many" | "one";
  }): QueryResult {
    const rows = rowsFor(state.table);
    const matches = (row: Row) => state.filters.every((filter) => row[filter.column] === filter.value);

    if (state.op === "select") {
      const found = rows.filter(matches);
      return { data: state.cardinality === "many" ? found : (found[0] ?? null), error: null };
    }

    const payload = { ...(state.payload ?? {}) };
    const lexofficeId = typeof payload.lexoffice_id === "string" ? payload.lexoffice_id : "";

    if (state.op === "upsert" && lexofficeId) {
      const existing = rows.find((row) => row.lexoffice_id === lexofficeId);
      if (existing) {
        Object.assign(existing, payload);
        return { data: { id: existing.id }, error: null };
      }
    }

    if (state.op === "insert" || state.op === "upsert") {
      if (lexofficeId && rows.some((row) => row.lexoffice_id === lexofficeId)) {
        return {
          data: null,
          error: { message: 'duplicate key value violates unique constraint "clients_lexoffice_id_key"' },
        };
      }
      const id = typeof payload.id === "string" ? payload.id : crypto.randomUUID();
      rows.push({ is_approved: true, lexoffice_id: null, lexoffice_contact_id: null, ...payload, id });
      return { data: { id }, error: null };
    }

    const targets = rows.filter(matches);
    if (lexofficeId && rows.some((row) => row.lexoffice_id === lexofficeId && !targets.includes(row))) {
      return {
        data: null,
        error: { message: 'duplicate key value violates unique constraint "clients_lexoffice_id_key"' },
      };
    }
    for (const row of targets) {
      Object.assign(row, payload);
    }
    return { data: targets[0] ?? null, error: null };
  }

  function chain(state: {
    table: string;
    op: "select" | "insert" | "update" | "upsert";
    payload: Row | null;
    filters: Array<{ column: string; value: unknown }>;
    cardinality: "many" | "one";
  }) {
    return {
      select() {
        return chain(state);
      },
      insert(payload: Row) {
        return chain({ ...state, op: "insert", payload });
      },
      update(payload: Row) {
        return chain({ ...state, op: "update", payload });
      },
      upsert(payload: Row) {
        return chain({ ...state, op: "upsert", payload });
      },
      eq(column: string, value: unknown) {
        return chain({ ...state, filters: [...state.filters, { column, value }] });
      },
      maybeSingle() {
        return chain({ ...state, cardinality: "one" });
      },
      single() {
        return chain({ ...state, cardinality: "one" });
      },
      then(
        onFulfilled: (value: QueryResult) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        return Promise.resolve(run(state)).then(onFulfilled, onRejected);
      },
    };
  }

  return {
    client: {
      from(table: string) {
        return chain({ table, op: "select", payload: null, filters: [], cardinality: "many" });
      },
    } as unknown as SupabaseClient,
    rows(table: string) {
      return rowsFor(table);
    },
  };
}

function lexofficeDeps(options?: {
  foundId?: string | null;
  pushError?: string;
  lexofficeId?: string;
}): {
  deps: TaskClientLexofficeDeps;
  lookups: string[];
  pushes: Array<{ companyName: string; email?: string | null }>;
} {
  const lookups: string[] = [];
  const pushes: Array<{ companyName: string; email?: string | null }> = [];
  const deps: TaskClientLexofficeDeps = {
    async findContactIdByEmail(email: string) {
      lookups.push(email);
      return options?.foundId ?? null;
    },
    async pushClient(params) {
      pushes.push(params);
      if (options?.pushError) {
        return { ok: false, error: options.pushError };
      }
      return { ok: true, lexofficeId: options?.lexofficeId ?? "lex-created" };
    },
  };
  return { deps, lookups, pushes };
}

test("a new booking client is created in Lexware and the id is stored", async () => {
  const db = createMockDb();
  const lex = lexofficeDeps();

  const clientId = await resolveOrCreateClientIdForTask(
    {
      company_name: "Northwind Studio",
      email: "ada@example.com",
      contact_first_name: "Ada",
      contact_last_name: "Lovelace",
      phone: "123",
    },
    db.client,
    lex.deps
  );

  assert.equal(typeof clientId, "string");
  assert.deepEqual(lex.lookups, ["ada@example.com"]);
  assert.equal(lex.pushes.length, 1);
  assert.equal(lex.pushes[0]?.companyName, "Northwind Studio");
  const row = db.rows("clients")[0];
  assert.equal(row?.lexoffice_id, "lex-created");
  assert.equal(row?.lexoffice_contact_id, "lex-created");
  assert.equal(row?.is_approved, true);
});

test("a new booking client without an email still gets a Lexware contact", async () => {
  const db = createMockDb();
  const lex = lexofficeDeps();

  await resolveOrCreateClientIdForTask({ company_name: "No Email GmbH" }, db.client, lex.deps);

  assert.deepEqual(lex.lookups, []);
  assert.equal(lex.pushes.length, 1);
  assert.equal(db.rows("clients")[0]?.lexoffice_id, "lex-created");
});

test("an existing Lexware id on the booking is kept and no contact is created", async () => {
  const db = createMockDb();
  const lex = lexofficeDeps();

  await resolveOrCreateClientIdForTask(
    { company_name: "Already Linked", lexoffice_contact_id: "lex-existing" },
    db.client,
    lex.deps
  );

  assert.equal(lex.pushes.length, 0);
  assert.deepEqual(lex.lookups, []);
  assert.equal(db.rows("clients")[0]?.lexoffice_id, "lex-existing");
});

test("saving a booking for an approved client without a Lexware id creates the contact", async () => {
  const db = createMockDb({
    clients: [{ id: "11111111-1111-4111-8111-111111111111", company_name: "Missing Lex", is_approved: true }],
  });
  const lex = lexofficeDeps({ lexofficeId: "lex-backfill" });

  const clientId = await resolveOrCreateClientIdForTask(
    { company_name: "Missing Lex", email: "missing@example.com" },
    db.client,
    lex.deps
  );

  assert.equal(clientId, "11111111-1111-4111-8111-111111111111");
  assert.equal(lex.pushes.length, 1);
  assert.equal(db.rows("clients")[0]?.lexoffice_id, "lex-backfill");
});

test("a pending portal client is not sent to Lexware from a booking", async () => {
  const db = createMockDb({
    clients: [{ id: "22222222-2222-4222-8222-222222222222", company_name: "Waiting Approval", is_approved: false }],
  });
  const lex = lexofficeDeps();

  await resolveOrCreateClientIdForTask(
    { company_name: "Waiting Approval", email: "wait@example.com" },
    db.client,
    lex.deps
  );

  assert.equal(lex.pushes.length, 0);
  assert.deepEqual(lex.lookups, []);
  assert.equal(db.rows("clients")[0]?.lexoffice_id ?? null, null);
});

test("an existing Lexware contact with the same email is linked instead of created", async () => {
  const db = createMockDb();
  const lex = lexofficeDeps({ foundId: "lex-by-email" });

  await resolveOrCreateClientIdForTask(
    { company_name: "Email Match", email: "match@example.com" },
    db.client,
    lex.deps
  );

  assert.equal(lex.pushes.length, 0);
  assert.equal(db.rows("clients")[0]?.lexoffice_id, "lex-by-email");
  assert.equal(db.rows("clients")[0]?.lexoffice_contact_id, "lex-by-email");
});

test("a Lexware id already stored on another client is not copied or duplicated", async () => {
  const db = createMockDb({
    clients: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        company_name: "Original",
        is_approved: true,
        lexoffice_id: "lex-taken",
        lexoffice_contact_id: "lex-taken",
      },
    ],
  });
  const lex = lexofficeDeps({ foundId: "lex-taken" });
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  try {
    const clientId = await resolveOrCreateClientIdForTask(
      { company_name: "Same Inbox", email: "shared@example.com" },
      db.client,
      lex.deps
    );
    assert.notEqual(clientId, "33333333-3333-4333-8333-333333333333");
    assert.equal(lex.pushes.length, 0);
    const created = db.rows("clients").find((row) => row.company_name === "Same Inbox");
    assert.equal(created?.lexoffice_id ?? null, null);
    assert.equal(warnings.length > 0, true);
  } finally {
    console.warn = originalWarn;
  }
});

test("a Lexware failure does not block the booking client", async () => {
  const db = createMockDb();
  const lex = lexofficeDeps({ pushError: "Lexoffice create failed (503): unavailable" });
  const originalWarn = console.warn;
  console.warn = () => undefined;

  try {
    const clientId = await resolveOrCreateClientIdForTask(
      { company_name: "Offline Lex", email: "offline@example.com" },
      db.client,
      lex.deps
    );
    assert.equal(typeof clientId, "string");
    assert.equal(db.rows("clients")[0]?.lexoffice_id ?? null, null);
  } finally {
    console.warn = originalWarn;
  }
});

test("the booking task stores the Lexware id created for a new client", async () => {
  const db = createMockDb();
  const lex = lexofficeDeps({ lexofficeId: "lex-on-task" });

  const payload = await attachClientIdToTaskPayload(
    {
      company_name: "Task Co",
      contact_first_name: "Grace",
      contact_last_name: "Hopper",
      email: "grace@example.com",
      lexoffice_contact_id: null,
    },
    db.client,
    lex.deps
  );

  assert.equal(payload.lexoffice_contact_id, "lex-on-task");
  assert.equal(typeof payload.client_id, "string");
  assert.equal(db.rows("clients")[0]?.lexoffice_id, "lex-on-task");
});
