import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";

const SOURCE = "11111111-1111-4111-8111-111111111111";
const TARGET = "22222222-2222-4222-8222-222222222222";
const STAFF = "33333333-3333-4333-8333-333333333333";
const LOSER_LEX = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const KEEPER_LEX = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const fixture = `
create schema if not exists private;

create or replace function private.is_staff()
returns boolean
language sql
stable
as $$ select false $$;

create table private.clients (
  id uuid primary key,
  company_name text not null,
  email text,
  phone text,
  street text,
  zip_code text,
  city text,
  country text,
  created_at timestamptz not null default timezone('utc', now()),
  contact_first_name text,
  contact_last_name text,
  lexoffice_contact_id text,
  contact_name text,
  billing_address text,
  lexoffice_id text unique,
  contact_persons jsonb not null default '[]'::jsonb,
  billing_street text,
  billing_city text,
  billing_postal_code text,
  billing_country text,
  address_supplement text,
  user_id uuid unique,
  first_name text,
  last_name text,
  company_address text,
  phone_number text,
  is_approved boolean not null default false,
  instagram text,
  tiktok text
);

create table public.contacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references private.clients(id) on delete cascade,
  first_name text not null default '',
  last_name text not null default '',
  phone text,
  role text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  reminder_dates timestamptz[] not null default '{}',
  is_primary boolean not null default false,
  instagram text,
  tiktok text,
  user_id uuid unique,
  login_disabled boolean not null default false
);
create unique index contacts_one_primary_per_company on public.contacts (company_id) where is_primary;

create table public.contact_emails (
  id uuid primary key default gen_random_uuid(),
  contact_id uuid not null references public.contacts(id) on delete cascade,
  email text not null,
  is_cc boolean not null default false,
  is_primary boolean not null default false,
  created_at timestamptz not null default timezone('utc', now())
);
create unique index contact_emails_contact_email_uidx on public.contact_emails (contact_id, lower(email));

create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  title text not null default '',
  status text not null default 'Booked',
  created_at timestamptz not null default timezone('utc', now()),
  company_name text,
  client_id uuid references private.clients(id) on delete set null,
  updated_at timestamptz,
  lexoffice_invoice_id text
);

create table public.client_pricing_tiers (
  client_id uuid primary key references private.clients(id) on delete cascade,
  tier text not null,
  updated_at timestamptz not null default timezone('utc', now())
);

create table public.bookings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  location_address text not null default '',
  requested_date date not null default current_date,
  requested_time time not null default '00:00',
  property_status text not null default '',
  created_at timestamptz not null default timezone('utc', now())
);
`;

const migration = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "sql/client-merge-backups.sql"),
  "utf8"
);

async function createDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(fixture);
  await db.exec(migration);
  return db;
}

async function seedClients(
  db: PGlite,
  input: {
    survivor?: Record<string, unknown>;
    loser?: Record<string, unknown>;
  } = {}
): Promise<void> {
  await db.query(
    `insert into private.clients (
      id, company_name, email, phone, street, instagram, tiktok, lexoffice_id, lexoffice_contact_id,
      contact_persons, contact_name, phone_number, is_approved
    ) values
    ($1, 'Northwind', 'keep@example.com', '111', null, null, null, $2, $2,
      $3::jsonb, 'Ada Lovelace', null, true),
    ($4, 'Other Studio', 'extra@example.com', '222', 'Main Street', '@model', '@tok', $5, $5,
      $6::jsonb, 'Grace Hopper', '333', true)`,
    [
      TARGET,
      KEEPER_LEX,
      JSON.stringify([{ id: "1", name: "Ada Lovelace", email: "keep@example.com", phone: "", role: "", isPrimary: true }]),
      SOURCE,
      LOSER_LEX,
      JSON.stringify([
        { id: "1", name: "Ada Lovelace", email: "keep@example.com", phone: "", role: "", isPrimary: true },
        { id: "2", name: "Grace Hopper", email: "grace@example.com", phone: "444", role: "", isPrimary: false },
      ]),
    ]
  );
  if (input.survivor) {
    const sets = Object.keys(input.survivor);
    if (sets.length > 0) {
      await db.query(
        `update private.clients set ${sets.map((key, index) => `${key} = $${index + 2}`).join(", ")} where id = $1`,
        [TARGET, ...sets.map((key) => input.survivor?.[key])]
      );
    }
  }
  if (input.loser) {
    const sets = Object.keys(input.loser);
    if (sets.length > 0) {
      await db.query(
        `update private.clients set ${sets.map((key, index) => `${key} = $${index + 2}`).join(", ")} where id = $1`,
        [SOURCE, ...sets.map((key) => input.loser?.[key])]
      );
    }
  }
}

test("empty client fields are filled and the survivor wins when both have a value", async () => {
  const db = await createDb();
  await seedClients(db);
  await db.query(`insert into public.tasks (company_name, client_id, lexoffice_invoice_id) values ('Other Studio', $1, 'INV-1')`, [
    SOURCE,
  ]);
  await db.query(`insert into public.client_pricing_tiers (client_id, tier) values ($1, 'standard'), ($2, 'legacy')`, [
    TARGET,
    SOURCE,
  ]);

  await db.query(`select public.merge_crm_clients($1, $2, $3)`, [SOURCE, TARGET, STAFF]);

  const survivor = await db.query<{
    company_name: string;
    email: string;
    phone: string;
    street: string;
    instagram: string;
    tiktok: string;
    lexoffice_id: string;
    contact_persons: Array<{ name?: string }>;
  }>(
    `select company_name, email, phone, street, instagram, tiktok, lexoffice_id, contact_persons
     from private.clients where id = $1`,
    [TARGET]
  );
  const row = survivor.rows[0];
  assert.ok(row);
  assert.equal(row.company_name, "Northwind");
  assert.equal(row.email, "keep@example.com");
  assert.equal(row.phone, "111");
  assert.equal(row.street, "Main Street");
  assert.equal(row.instagram, "@model");
  assert.equal(row.tiktok, "@tok");
  assert.equal(row.lexoffice_id, KEEPER_LEX);
  const names = row.contact_persons.map((person) => person.name);
  assert.deepEqual(names, ["Ada Lovelace", "Grace Hopper"]);

  const loser = await db.query(`select id from private.clients where id = $1`, [SOURCE]);
  assert.equal(loser.rows.length, 0);

  const tier = await db.query<{ tier: string }>(`select tier from public.client_pricing_tiers where client_id = $1`, [
    TARGET,
  ]);
  assert.equal(tier.rows[0]?.tier, "standard");
  const task = await db.query<{ client_id: string; company_name: string }>(
    `select client_id, company_name from public.tasks`
  );
  assert.equal(task.rows[0]?.client_id, TARGET);
  assert.equal(task.rows[0]?.company_name, "Northwind");
});

test("a different email or phone is kept on a contact, and a different Lexware id is noted", async () => {
  const db = await createDb();
  await seedClients(db);
  await db.query(`select public.merge_crm_clients($1, $2, $3)`, [SOURCE, TARGET, STAFF]);

  const contacts = await db.query<{ first_name: string; last_name: string; phone: string | null; is_primary: boolean; email: string | null }>(
    `select contact.first_name, contact.last_name, contact.phone, contact.is_primary, email.email
     from public.contacts as contact
     left join public.contact_emails as email on email.contact_id = contact.id
     where contact.company_id = $1
     order by contact.created_at`,
    [TARGET]
  );
  assert.equal(contacts.rows.some((contact) => contact.is_primary), false);
  assert.equal(
    contacts.rows.some((contact) => contact.email === "extra@example.com"),
    true
  );
  const phones = contacts.rows.map((contact) => contact.phone).filter(Boolean);
  assert.ok(phones.includes("222"));
  const survivorPhone = await db.query<{ phone_number: string }>(
    `select phone_number from private.clients where id = $1`,
    [TARGET]
  );
  assert.equal(survivorPhone.rows[0]?.phone_number, "333");

  const note = await db.query<{ body: string }>(`select body from private.client_staff_notes where client_id = $1`, [
    TARGET,
  ]);
  assert.match(note.rows[0]?.body ?? "", new RegExp(LOSER_LEX));
  assert.match(note.rows[0]?.body ?? "", /Merge those contacts by hand in Lexware/);
  assert.equal((note.rows[0]?.body ?? "").includes("standard"), false);

  const backup = await db.query<{ staff_user_id: string; survivor_id: string; loser_id: string; payload: { discardedLexofficeId?: string; loser?: { id?: string }; tasks?: unknown[] } }>(
    `select staff_user_id, survivor_id, loser_id, payload from private.client_merge_backups`
  );
  assert.equal(backup.rows.length, 1);
  assert.equal(backup.rows[0]?.staff_user_id, STAFF);
  assert.equal(backup.rows[0]?.survivor_id, TARGET);
  assert.equal(backup.rows[0]?.loser_id, SOURCE);
  assert.equal(backup.rows[0]?.payload.discardedLexofficeId, LOSER_LEX);
  assert.equal(backup.rows[0]?.payload.loser?.id, SOURCE);
});

test("the loser's pricing tier moves only when the survivor has none", async () => {
  const db = await createDb();
  await seedClients(db, {
    survivor: { lexoffice_id: null, lexoffice_contact_id: null, email: null, phone: null },
    loser: { email: "only@example.com", phone: "555" },
  });
  await db.query(`insert into public.client_pricing_tiers (client_id, tier) values ($1, 'legacy')`, [SOURCE]);

  await db.query(`select public.merge_crm_clients($1, $2, $3)`, [SOURCE, TARGET, STAFF]);

  const survivor = await db.query<{ email: string; phone: string; lexoffice_id: string }>(
    `select email, phone, lexoffice_id from private.clients where id = $1`,
    [TARGET]
  );
  assert.equal(survivor.rows[0]?.email, "only@example.com");
  assert.equal(survivor.rows[0]?.phone, "555");
  assert.equal(survivor.rows[0]?.lexoffice_id, LOSER_LEX);
  const notes = await db.query(`select body from private.client_staff_notes`);
  assert.equal(notes.rows.length, 0);
  const tier = await db.query<{ client_id: string; tier: string }>(`select client_id, tier from public.client_pricing_tiers`);
  assert.equal(tier.rows.length, 1);
  assert.equal(tier.rows[0]?.client_id, TARGET);
  assert.equal(tier.rows[0]?.tier, "legacy");
  const extras = await db.query(`select id from public.contacts`);
  assert.equal(extras.rows.length, 0);
});

test("a failure rolls the merge back and does not leave a backup", async () => {
  const db = await createDb();
  await seedClients(db);
  await db.exec(`
    create or replace function private.fail_client_delete()
    returns trigger
    language plpgsql
    as $fn$
    begin
      if current_setting('merge.fail', true) = '1' then
        raise exception 'forced merge failure';
      end if;
      return old;
    end;
    $fn$;
    create trigger fail_client_delete
    before delete on private.clients
    for each row execute function private.fail_client_delete();
  `);
  await db.exec(`select set_config('merge.fail', '1', false)`);

  await assert.rejects(() => db.query(`select public.merge_crm_clients($1, $2, $3)`, [SOURCE, TARGET, STAFF]));

  const clients = await db.query<{ id: string; email: string; street: string | null }>(
    `select id, email, street from private.clients order by company_name`
  );
  assert.equal(clients.rows.length, 2);
  const survivor = clients.rows.find((row) => row.id === TARGET);
  assert.equal(survivor?.email, "keep@example.com");
  assert.equal(survivor?.street, null);
  const backups = await db.query(`select id from private.client_merge_backups`);
  assert.equal(backups.rows.length, 0);
  const notes = await db.query(`select client_id from private.client_staff_notes`);
  assert.equal(notes.rows.length, 0);
  const moved = await db.query(`select id from public.contacts`);
  assert.equal(moved.rows.length, 0);
});
