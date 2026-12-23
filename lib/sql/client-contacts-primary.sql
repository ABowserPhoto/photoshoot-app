-- Additive contacts under a client. Does not delete client rows, JSON contact
-- persons, bookings, or Lexware links. Apply on merge, or already applied as
-- client_contacts_primary when the preview needs the columns.
-- Lexware's API can write only one company contact person. is_primary marks
-- which person Workflow sends. The rest stay in this table.

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS is_primary boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS instagram text,
  ADD COLUMN IF NOT EXISTS tiktok text;

COMMENT ON COLUMN public.contacts.is_primary IS
  'The one person sent to Lexware as the company contact person. One per client.';
COMMENT ON COLUMN public.contacts.instagram IS 'Optional Instagram handle for this person. Not the client-level handle.';
COMMENT ON COLUMN public.contacts.tiktok IS 'Optional TikTok handle for this person. Not the client-level handle.';

-- Copy JSON contact persons that are not already a contacts row. Keep the JSON.
INSERT INTO public.contacts (company_id, first_name, last_name, phone, role, is_primary)
SELECT
  client_row.id,
  CASE
    WHEN array_length(parts, 1) > 1 THEN array_to_string(parts[1:array_length(parts, 1) - 1], ' ')
    ELSE coalesce(parts[1], '')
  END,
  CASE
    WHEN array_length(parts, 1) > 1 THEN parts[array_length(parts, 1)]
    ELSE ''
  END,
  NULLIF(btrim(person->>'phone'), ''),
  NULLIF(btrim(person->>'role'), ''),
  false
FROM public.clients AS client_row
CROSS JOIN LATERAL jsonb_array_elements(coalesce(client_row.contact_persons, '[]'::jsonb)) AS person
CROSS JOIN LATERAL (
  SELECT regexp_split_to_array(btrim(coalesce(person->>'name', '')), '\s+') AS parts
) AS split
WHERE btrim(coalesce(person->>'name', '')) <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM public.contacts AS existing
    WHERE existing.company_id = client_row.id
      AND lower(btrim(concat_ws(' ', existing.first_name, existing.last_name)))
        = lower(btrim(person->>'name'))
  );

INSERT INTO public.contact_emails (contact_id, email, is_primary, is_cc)
SELECT contact_row.id, btrim(person->>'email'), true, false
FROM public.clients AS client_row
CROSS JOIN LATERAL jsonb_array_elements(coalesce(client_row.contact_persons, '[]'::jsonb)) AS person
JOIN public.contacts AS contact_row
  ON contact_row.company_id = client_row.id
 AND lower(btrim(concat_ws(' ', contact_row.first_name, contact_row.last_name)))
   = lower(btrim(person->>'name'))
WHERE btrim(coalesce(person->>'email', '')) <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM public.contact_emails AS existing_email
    WHERE existing_email.contact_id = contact_row.id
      AND lower(existing_email.email) = lower(btrim(person->>'email'))
  );

WITH ranked AS (
  SELECT
    contact_row.id,
    row_number() OVER (
      PARTITION BY contact_row.company_id
      ORDER BY
        CASE
          WHEN EXISTS (
            SELECT 1
            FROM public.contact_emails AS email_row
            JOIN public.clients AS client_row ON client_row.id = contact_row.company_id
            WHERE email_row.contact_id = contact_row.id
              AND client_row.email IS NOT NULL
              AND lower(email_row.email) = lower(client_row.email)
          ) THEN 0
          ELSE 1
        END,
        contact_row.created_at,
        contact_row.id
    ) AS rn
  FROM public.contacts AS contact_row
)
UPDATE public.contacts AS contact_row
SET is_primary = ranked.rn = 1
FROM ranked
WHERE contact_row.id = ranked.id
  AND contact_row.is_primary IS DISTINCT FROM (ranked.rn = 1);

CREATE UNIQUE INDEX IF NOT EXISTS contacts_one_primary_per_company
  ON public.contacts (company_id)
  WHERE is_primary;

-- A portal login belongs to the client, not to one contact. That user may read
-- only that client's people. Staff keep the existing staff policy.
DROP POLICY IF EXISTS contacts_own_client_select ON public.contacts;
CREATE POLICY contacts_own_client_select
  ON public.contacts
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.clients AS client_row
      WHERE client_row.id = contacts.company_id
        AND client_row.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS contact_emails_own_client_select ON public.contact_emails;
CREATE POLICY contact_emails_own_client_select
  ON public.contact_emails
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.contacts AS contact_row
      JOIN public.clients AS client_row ON client_row.id = contact_row.company_id
      WHERE contact_row.id = contact_emails.contact_id
        AND client_row.user_id = auth.uid()
    )
  );
