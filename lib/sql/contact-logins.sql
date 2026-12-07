-- Additive contact logins. Does not remove clients.user_id.
-- clients.user_id remains the agency login and is treated as the primary contact.
-- A non-primary contact login sees only tasks whose contact_id is that person.
-- Prices are visible to the whole agency. The tier name is not in client_rates.

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS user_id uuid,
  ADD COLUMN IF NOT EXISTS login_disabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.contacts.user_id IS
  'Portal login for this person. The client row user_id is still the agency primary login.';
COMMENT ON COLUMN public.contacts.login_disabled IS
  'True when staff disabled this contact login. The auth user is banned and no email is sent.';

CREATE UNIQUE INDEX IF NOT EXISTS contacts_user_id_key
  ON public.contacts (user_id);

CREATE OR REPLACE FUNCTION private.viewer_contact_id(agency_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, private
AS $$
  SELECT contact_row.id
  FROM public.contacts AS contact_row
  WHERE contact_row.company_id = agency_id
    AND contact_row.user_id = auth.uid()
    AND contact_row.login_disabled IS NOT TRUE
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION private.viewer_is_agency_primary(agency_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, private
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM private.clients AS client_row
        WHERE client_row.id = agency_id
          AND client_row.user_id = auth.uid()
      )
      OR EXISTS (
        SELECT 1
        FROM public.contacts AS contact_row
        WHERE contact_row.company_id = agency_id
          AND contact_row.user_id = auth.uid()
          AND contact_row.is_primary IS TRUE
          AND contact_row.login_disabled IS NOT TRUE
      )
    );
$$;

CREATE OR REPLACE FUNCTION private.viewer_in_agency(agency_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, private
AS $$
  SELECT private.viewer_is_agency_primary(agency_id)
    OR private.viewer_contact_id(agency_id) IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION private.viewer_contact_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.viewer_is_agency_primary(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.viewer_in_agency(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.viewer_contact_id(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.viewer_is_agency_primary(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.viewer_in_agency(uuid) TO authenticated, service_role;

DROP POLICY IF EXISTS "Clients can view own client record" ON private.clients;
CREATE POLICY "Clients can view own client record"
  ON private.clients
  FOR SELECT
  TO authenticated
  USING (
    user_id = auth.uid()
    OR id IN (
      SELECT contact_row.company_id
      FROM public.contacts AS contact_row
      WHERE contact_row.user_id = auth.uid()
        AND contact_row.login_disabled IS NOT TRUE
    )
  );

DROP POLICY IF EXISTS "Clients can view own booking tasks" ON public.tasks;
CREATE POLICY "Clients can view own booking tasks"
  ON public.tasks
  FOR SELECT
  TO authenticated
  USING (
    client_id IS NOT NULL
    AND private.viewer_in_agency(client_id)
    AND (
      private.viewer_is_agency_primary(client_id)
      OR contact_id = private.viewer_contact_id(client_id)
    )
  );

DROP POLICY IF EXISTS "Clients and staff can view relevant bookings" ON public.bookings;
CREATE POLICY "Clients and staff can view relevant bookings"
  ON public.bookings
  FOR SELECT
  TO authenticated
  USING (
    private.is_staff()
    OR auth.uid() = user_id
    OR EXISTS (
      SELECT 1
      FROM private.clients AS client_row
      WHERE private.viewer_is_agency_primary(client_row.id)
        AND (
          bookings.user_id = client_row.user_id
          OR bookings.user_id IN (
            SELECT contact_row.user_id
            FROM public.contacts AS contact_row
            WHERE contact_row.company_id = client_row.id
              AND contact_row.user_id IS NOT NULL
          )
        )
    )
  );

DROP POLICY IF EXISTS contacts_own_client_select ON public.contacts;
CREATE POLICY contacts_own_client_select
  ON public.contacts
  FOR SELECT
  TO authenticated
  USING (
    user_id = auth.uid()
    OR private.viewer_is_agency_primary(company_id)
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
      WHERE contact_row.id = contact_emails.contact_id
        AND (
          contact_row.user_id = auth.uid()
          OR private.viewer_is_agency_primary(contact_row.company_id)
        )
    )
  );

DROP POLICY IF EXISTS pricing_tier_prices_select_own_tier ON public.pricing_tier_prices;
CREATE POLICY pricing_tier_prices_select_own_tier
  ON public.pricing_tier_prices
  FOR SELECT
  TO authenticated
  USING (
    active IS TRUE
    AND EXISTS (
      SELECT 1
      FROM public.clients AS client_profile
      WHERE private.viewer_in_agency(client_profile.id)
        AND client_profile.is_approved IS TRUE
        AND client_profile.pricing_tier IS NOT NULL
        AND client_profile.pricing_tier = pricing_tier_prices.tier
    )
  );

CREATE OR REPLACE VIEW public.client_rates
WITH (security_invoker = false) AS
SELECT
  price_row.id,
  price_row.item_key,
  price_row.label_de,
  price_row.label_en,
  price_row.unit,
  price_row.price_net_cents,
  price_row.sort_order,
  price_row.active
FROM public.pricing_tier_prices AS price_row
WHERE price_row.active IS TRUE
  AND price_row.tier = (
    SELECT client_profile.pricing_tier
    FROM public.clients AS client_profile
    WHERE private.viewer_in_agency(client_profile.id)
      AND client_profile.is_approved IS TRUE
      AND client_profile.pricing_tier IS NOT NULL
    LIMIT 1
  );

COMMENT ON VIEW public.client_rates IS
  'Agency prices for the signed-in client or contact. The pricing tier name is not included.';

REVOKE ALL ON TABLE public.client_rates FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.client_rates TO authenticated, service_role;

-- Table-level SELECT includes every column, so column REVOKE does not hide tier.
-- Staff pricing edits use the service role. Portal users read public.client_rates.
REVOKE SELECT ON TABLE public.pricing_tier_prices FROM authenticated;
GRANT SELECT (
  id,
  item_key,
  label_de,
  label_en,
  unit,
  price_net_cents,
  sort_order,
  active,
  updated_at
) ON TABLE public.pricing_tier_prices TO authenticated;
