-- Roles exist on Supabase. The merge tests create them when running on a fresh database.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END $$;

-- Atomic client merge with a staff-only backup.
-- Not applied to production until this pull request is merged.
--
-- private.clients has no website or notes column. Every stored scalar is filled
-- below. A discarded Lexware id is kept in the backup and in private.client_staff_notes,
-- which is not on the public.clients view and is not readable by portal accounts.

CREATE TABLE IF NOT EXISTS private.client_merge_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merged_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  staff_user_id uuid,
  survivor_id uuid NOT NULL,
  loser_id uuid NOT NULL,
  payload jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS client_merge_backups_survivor_idx
  ON private.client_merge_backups (survivor_id, merged_at DESC);

COMMENT ON TABLE private.client_merge_backups IS
  'Snapshot taken before a CRM client merge deletes the losing row. Staff only. No portal access.';

CREATE TABLE IF NOT EXISTS private.client_staff_notes (
  client_id uuid PRIMARY KEY REFERENCES private.clients(id) ON DELETE CASCADE,
  body text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

COMMENT ON TABLE private.client_staff_notes IS
  'Staff-only notes on a CRM client. Not part of public.clients, so portal accounts cannot read them.';

ALTER TABLE private.client_merge_backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.client_staff_notes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_merge_backups_staff_select ON private.client_merge_backups;
CREATE POLICY client_merge_backups_staff_select
  ON private.client_merge_backups
  FOR SELECT
  TO authenticated
  USING ((SELECT private.is_staff()));

DROP POLICY IF EXISTS client_staff_notes_staff_select ON private.client_staff_notes;
CREATE POLICY client_staff_notes_staff_select
  ON private.client_staff_notes
  FOR SELECT
  TO authenticated
  USING ((SELECT private.is_staff()));

REVOKE ALL ON private.client_merge_backups FROM PUBLIC, anon, authenticated;
REVOKE ALL ON private.client_staff_notes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON private.client_merge_backups TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON private.client_staff_notes TO service_role;
GRANT SELECT ON private.client_staff_notes TO authenticated;
GRANT SELECT, INSERT ON private.client_merge_backups TO service_role;

CREATE OR REPLACE VIEW public.client_staff_notes
WITH (security_invoker = true) AS
SELECT client_id, body, updated_at
FROM private.client_staff_notes;

COMMENT ON VIEW public.client_staff_notes IS
  'Staff-only client notes. security_invoker so private.client_staff_notes RLS applies.';

REVOKE ALL ON public.client_staff_notes FROM PUBLIC, anon;
GRANT SELECT ON public.client_staff_notes TO authenticated, service_role;

CREATE OR REPLACE FUNCTION private.present_text(keep text, fill text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO public, private
AS $$
  SELECT CASE
    WHEN btrim(coalesce(keep, '')) <> '' THEN keep
    WHEN btrim(coalesce(fill, '')) <> '' THEN fill
    ELSE NULL
  END
$$;

CREATE OR REPLACE FUNCTION private.same_email(left_email text, right_email text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO public, private
AS $$
  SELECT lower(btrim(coalesce(left_email, ''))) <> ''
    AND lower(btrim(coalesce(left_email, ''))) = lower(btrim(coalesce(right_email, '')))
$$;

CREATE OR REPLACE FUNCTION private.same_phone(left_phone text, right_phone text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO public, private
AS $$
  SELECT regexp_replace(coalesce(left_phone, ''), '[^0-9+]', '', 'g') <> ''
    AND regexp_replace(coalesce(left_phone, ''), '[^0-9+]', '', 'g')
      = regexp_replace(coalesce(right_phone, ''), '[^0-9+]', '', 'g')
$$;

CREATE OR REPLACE FUNCTION private.contact_person_key(person jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO public, private
AS $$
  SELECT lower(btrim(coalesce(person->>'name', ''))) || '|' || lower(btrim(coalesce(person->>'email', '')))
$$;

CREATE OR REPLACE FUNCTION private.merge_contact_person_lists(keep jsonb, extra jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO public, private
AS $$
DECLARE
  result jsonb := CASE
    WHEN keep IS NOT NULL AND jsonb_typeof(keep) = 'array' THEN keep
    ELSE '[]'::jsonb
  END;
  person jsonb;
  person_key text;
  seen text[] := ARRAY[]::text[];
  existing jsonb;
  result_has_rows boolean;
BEGIN
  FOR existing IN SELECT value FROM jsonb_array_elements(result) AS value
  LOOP
    seen := array_append(seen, private.contact_person_key(existing));
  END LOOP;

  IF extra IS NULL OR jsonb_typeof(extra) <> 'array' THEN
    RETURN result;
  END IF;

  result_has_rows := jsonb_array_length(result) > 0;
  FOR person IN SELECT value FROM jsonb_array_elements(extra) AS value
  LOOP
    person_key := private.contact_person_key(person);
    IF person_key = '|' OR person_key = ANY(seen) THEN
      CONTINUE;
    END IF;
    IF result_has_rows THEN
      person := person || jsonb_build_object('isPrimary', false, 'is_primary', false);
    END IF;
    result := result || jsonb_build_array(person);
    seen := array_append(seen, person_key);
    result_has_rows := true;
  END LOOP;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.merge_crm_clients(
  p_source_id uuid,
  p_target_id uuid,
  p_staff_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, private
AS $$
DECLARE
  source private.clients%ROWTYPE;
  target private.clients%ROWTYPE;
  source_lex text;
  target_lex text;
  kept_lex text;
  discarded_lex text;
  kept_company text;
  agency_user uuid;
  assignments jsonb := '{}'::jsonb;
  used_users uuid[] := ARRAY[]::uuid[];
  contact_row record;
  open_contact uuid;
  source_user uuid;
  filled_email text;
  filled_phone text;
  filled_phone_number text;
  extra_email text;
  extra_phones text[] := ARRAY[]::text[];
  phone_value text;
  match_contact uuid;
  created_contact uuid;
  note_text text;
  payload jsonb;
  source_contact_ids uuid[];
  deleted_count integer;
BEGIN
  IF p_source_id IS NULL OR p_target_id IS NULL THEN
    RAISE EXCEPTION 'sourceId and targetId are required.';
  END IF;
  IF p_source_id = p_target_id THEN
    RAISE EXCEPTION 'sourceId and targetId must be different.';
  END IF;

  SELECT * INTO source FROM private.clients WHERE id = p_source_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source client not found.';
  END IF;
  SELECT * INTO target FROM private.clients WHERE id = p_target_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target client not found.';
  END IF;
  IF btrim(coalesce(target.company_name, '')) = '' THEN
    RAISE EXCEPTION 'Target client must have a company name.';
  END IF;

  PERFORM 1 FROM public.contacts WHERE company_id IN (source.id, target.id) FOR UPDATE;
  PERFORM 1 FROM public.tasks WHERE client_id IN (source.id, target.id) FOR UPDATE;

  source_lex := nullif(btrim(coalesce(nullif(btrim(source.lexoffice_id), ''), nullif(btrim(source.lexoffice_contact_id), ''))), '');
  target_lex := nullif(btrim(coalesce(nullif(btrim(target.lexoffice_id), ''), nullif(btrim(target.lexoffice_contact_id), ''))), '');
  IF target_lex IS NULL THEN
    kept_lex := source_lex;
    discarded_lex := NULL;
  ELSIF source_lex IS NOT NULL AND source_lex <> target_lex THEN
    kept_lex := target_lex;
    discarded_lex := source_lex;
  ELSE
    kept_lex := target_lex;
    discarded_lex := NULL;
  END IF;

  kept_company := target.company_name;
  filled_email := private.present_text(target.email, source.email);
  filled_phone := private.present_text(target.phone, source.phone);
  filled_phone_number := private.present_text(target.phone_number, source.phone_number);

  IF btrim(coalesce(source.email, '')) <> '' AND NOT private.same_email(source.email, filled_email) THEN
    extra_email := btrim(source.email);
  END IF;
  IF btrim(coalesce(source.phone, '')) <> ''
    AND NOT private.same_phone(source.phone, filled_phone)
    AND NOT private.same_phone(source.phone, filled_phone_number) THEN
    extra_phones := array_append(extra_phones, btrim(source.phone));
  END IF;
  IF btrim(coalesce(source.phone_number, '')) <> ''
    AND NOT private.same_phone(source.phone_number, filled_phone)
    AND NOT private.same_phone(source.phone_number, filled_phone_number)
    AND NOT private.same_phone(source.phone_number, source.phone) THEN
    extra_phones := array_append(extra_phones, btrim(source.phone_number));
  END IF;

  FOR contact_row IN
    SELECT id, user_id
    FROM public.contacts
    WHERE company_id IN (source.id, target.id)
      AND user_id IS NOT NULL
  LOOP
    assignments := assignments || jsonb_build_object(contact_row.id::text, contact_row.user_id);
    used_users := array_append(used_users, contact_row.user_id);
  END LOOP;

  agency_user := target.user_id;
  IF agency_user IS NOT NULL AND NOT agency_user = ANY(used_users) THEN
    used_users := array_append(used_users, agency_user);
  END IF;

  source_user := source.user_id;
  IF source_user IS NOT NULL AND NOT source_user = ANY(used_users) THEN
    SELECT contact.id INTO open_contact
    FROM public.contacts AS contact
    WHERE contact.company_id IN (source.id, target.id)
      AND NOT (assignments ? contact.id::text)
    ORDER BY (contact.company_id = source.id) DESC, contact.is_primary DESC, contact.created_at
    LIMIT 1;

    IF open_contact IS NOT NULL THEN
      assignments := assignments || jsonb_build_object(open_contact::text, source_user);
      used_users := array_append(used_users, source_user);
    ELSIF agency_user IS NULL THEN
      agency_user := source_user;
      used_users := array_append(used_users, source_user);
    ELSE
      RAISE EXCEPTION 'Both clients have logins and every contact already has one. Disable a contact login, then merge again.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  SELECT coalesce(array_agg(id), ARRAY[]::uuid[]) INTO source_contact_ids
  FROM public.contacts
  WHERE company_id = source.id;

  payload := jsonb_build_object(
    'loser', to_jsonb(source),
    'survivorBefore', to_jsonb(target),
    'discardedLexofficeId', discarded_lex,
    'contacts', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'contact', to_jsonb(contact),
        'emails', coalesce((
          SELECT jsonb_agg(to_jsonb(email_row) ORDER BY email_row.created_at)
          FROM public.contact_emails AS email_row
          WHERE email_row.contact_id = contact.id
        ), '[]'::jsonb)
      ) ORDER BY contact.created_at)
      FROM public.contacts AS contact
      WHERE contact.company_id IN (source.id, target.id)
    ), '[]'::jsonb),
    'tasks', coalesce((
      SELECT jsonb_agg(to_jsonb(task) ORDER BY task.created_at)
      FROM public.tasks AS task
      WHERE task.client_id = source.id
         OR (
           task.client_id IS NULL
           AND btrim(coalesce(source.company_name, '')) <> ''
           AND lower(btrim(task.company_name)) = lower(btrim(source.company_name))
         )
    ), '[]'::jsonb),
    'tiers', coalesce((
      SELECT jsonb_agg(to_jsonb(tier_row))
      FROM public.client_pricing_tiers AS tier_row
      WHERE tier_row.client_id IN (source.id, target.id)
    ), '[]'::jsonb),
    'bookings', coalesce((
      SELECT jsonb_agg(to_jsonb(booking) ORDER BY booking.created_at)
      FROM public.bookings AS booking
      WHERE booking.user_id IS NOT NULL
        AND booking.user_id IN (source.user_id, target.user_id)
    ), '[]'::jsonb)
  );

  UPDATE private.clients
  SET
    user_id = NULL,
    lexoffice_id = NULL,
    lexoffice_contact_id = NULL
  WHERE id = source.id;

  UPDATE private.clients
  SET
    company_name = kept_company,
    email = filled_email,
    phone = filled_phone,
    phone_number = filled_phone_number,
    street = private.present_text(target.street, source.street),
    zip_code = private.present_text(target.zip_code, source.zip_code),
    city = private.present_text(target.city, source.city),
    country = private.present_text(target.country, source.country),
    contact_first_name = private.present_text(target.contact_first_name, source.contact_first_name),
    contact_last_name = private.present_text(target.contact_last_name, source.contact_last_name),
    contact_name = private.present_text(target.contact_name, source.contact_name),
    billing_address = private.present_text(target.billing_address, source.billing_address),
    billing_street = private.present_text(target.billing_street, source.billing_street),
    billing_city = private.present_text(target.billing_city, source.billing_city),
    billing_postal_code = private.present_text(target.billing_postal_code, source.billing_postal_code),
    billing_country = private.present_text(target.billing_country, source.billing_country),
    address_supplement = private.present_text(target.address_supplement, source.address_supplement),
    company_address = private.present_text(target.company_address, source.company_address),
    first_name = private.present_text(target.first_name, source.first_name),
    last_name = private.present_text(target.last_name, source.last_name),
    instagram = private.present_text(target.instagram, source.instagram),
    tiktok = private.present_text(target.tiktok, source.tiktok),
    contact_persons = private.merge_contact_person_lists(target.contact_persons, source.contact_persons),
    lexoffice_id = kept_lex,
    lexoffice_contact_id = kept_lex,
    user_id = agency_user
  WHERE id = target.id;

  IF EXISTS (SELECT 1 FROM public.contacts WHERE company_id = target.id AND is_primary) THEN
    UPDATE public.contacts
    SET is_primary = false, updated_at = timezone('utc', now())
    WHERE company_id = source.id AND is_primary;
  END IF;

  UPDATE public.contacts
  SET company_id = target.id, updated_at = timezone('utc', now())
  WHERE company_id = source.id;

  UPDATE public.contacts AS contact
  SET user_id = (assignments ->> contact.id::text)::uuid, updated_at = timezone('utc', now())
  WHERE contact.company_id = target.id
    AND assignments ? contact.id::text
    AND contact.user_id IS DISTINCT FROM (assignments ->> contact.id::text)::uuid;

  IF extra_email IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.contact_emails AS email_row
    JOIN public.contacts AS contact ON contact.id = email_row.contact_id
    WHERE contact.company_id = target.id
      AND private.same_email(email_row.email, extra_email)
  ) THEN
    extra_email := NULL;
  END IF;

  IF extra_email IS NOT NULL OR coalesce(array_length(extra_phones, 1), 0) > 0 THEN
    SELECT contact.id INTO match_contact
    FROM public.contacts AS contact
    WHERE contact.id = ANY(source_contact_ids)
      AND lower(btrim(contact.first_name || ' ' || contact.last_name)) = lower(btrim(coalesce(source.contact_name, '')))
      AND btrim(coalesce(source.contact_name, '')) <> ''
    ORDER BY contact.created_at
    LIMIT 1;

    IF extra_email IS NOT NULL AND match_contact IS NOT NULL THEN
      INSERT INTO public.contact_emails (contact_id, email, is_cc, is_primary)
      SELECT match_contact, extra_email, false, NOT EXISTS (
        SELECT 1 FROM public.contact_emails AS existing WHERE existing.contact_id = match_contact AND existing.is_primary
      )
      WHERE NOT EXISTS (
        SELECT 1 FROM public.contact_emails AS existing
        WHERE existing.contact_id = match_contact
          AND private.same_email(existing.email, extra_email)
      );
      extra_email := NULL;
    END IF;

    IF extra_email IS NOT NULL THEN
      INSERT INTO public.contacts (company_id, first_name, last_name, phone, is_primary)
      VALUES (
        target.id,
        coalesce(nullif(split_part(btrim(coalesce(source.contact_name, '')), ' ', 1), ''), ''),
        coalesce(
          nullif(regexp_replace(btrim(coalesce(source.contact_name, '')), '^\S+\s*', ''), ''),
          'Additional contact'
        ),
        NULL,
        false
      )
      RETURNING id INTO created_contact;
      INSERT INTO public.contact_emails (contact_id, email, is_cc, is_primary)
      VALUES (created_contact, extra_email, false, true);
      extra_email := NULL;
    END IF;

    FOREACH phone_value IN ARRAY extra_phones
    LOOP
      IF created_contact IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.contacts WHERE id = created_contact AND btrim(coalesce(phone, '')) = ''
      ) THEN
        UPDATE public.contacts SET phone = phone_value, updated_at = timezone('utc', now()) WHERE id = created_contact;
      ELSIF match_contact IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.contacts WHERE id = match_contact AND btrim(coalesce(phone, '')) = ''
      ) THEN
        UPDATE public.contacts SET phone = phone_value, updated_at = timezone('utc', now()) WHERE id = match_contact;
      ELSIF NOT EXISTS (
        SELECT 1 FROM public.contacts
        WHERE company_id = target.id AND private.same_phone(phone, phone_value)
      ) THEN
        INSERT INTO public.contacts (company_id, first_name, last_name, phone, is_primary)
        VALUES (target.id, '', 'Additional contact', phone_value, false);
      END IF;
    END LOOP;
  END IF;

  UPDATE public.tasks
  SET
    client_id = target.id,
    company_name = kept_company,
    updated_at = timezone('utc', now())
  WHERE client_id = source.id
     OR (
       client_id IS NULL
       AND btrim(coalesce(source.company_name, '')) <> ''
       AND lower(btrim(company_name)) = lower(btrim(source.company_name))
     );

  IF NOT EXISTS (SELECT 1 FROM public.client_pricing_tiers WHERE client_id = target.id)
     AND EXISTS (SELECT 1 FROM public.client_pricing_tiers WHERE client_id = source.id) THEN
    UPDATE public.client_pricing_tiers
    SET client_id = target.id, updated_at = timezone('utc', now())
    WHERE client_id = source.id;
  END IF;

  IF discarded_lex IS NOT NULL THEN
    note_text := format(
      'Lexware contact %s was on the merged client and was not copied, because this client already has Lexware contact %s. Merge those contacts by hand in Lexware. Lexware was not changed.',
      discarded_lex,
      kept_lex
    );
    INSERT INTO private.client_staff_notes (client_id, body)
    VALUES (target.id, note_text)
    ON CONFLICT (client_id) DO UPDATE
    SET
      body = CASE
        WHEN private.client_staff_notes.body LIKE '%' || discarded_lex || '%' THEN private.client_staff_notes.body
        WHEN btrim(private.client_staff_notes.body) = '' THEN EXCLUDED.body
        ELSE private.client_staff_notes.body || E'\n' || EXCLUDED.body
      END,
      updated_at = timezone('utc', now());
  END IF;

  INSERT INTO private.client_merge_backups (staff_user_id, survivor_id, loser_id, payload)
  VALUES (p_staff_user_id, target.id, source.id, payload || jsonb_build_object('staffNote', note_text));

  DELETE FROM private.clients WHERE id = source.id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  IF deleted_count <> 1 THEN
    RAISE EXCEPTION 'Source client could not be removed.';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'survivorId', target.id,
    'discardedLexofficeId', discarded_lex
  );
END;
$$;

REVOKE ALL ON FUNCTION public.merge_crm_clients(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_crm_clients(uuid, uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION private.present_text(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.same_email(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.same_phone(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.contact_person_key(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.merge_contact_person_lists(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
