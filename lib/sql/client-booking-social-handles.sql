-- Optional Instagram and TikTok handles for CRM clients, photoshoot bookings (tasks),
-- and website booking requests (bookings).
--
-- Captions normalize these to @handle. A booking value overrides the client value
-- for that network; an empty booking value falls back to the client profile.
-- Applied remotely as migration client_booking_social_handles.
--
-- public.clients is a security_invoker view over private.clients. New columns are
-- appended after pricing_tier so existing column order stays intact. RLS policies
-- are unchanged: clients still see only their own row, staff see all rows, and
-- pricing tier names stay on client_pricing_tiers (not copied onto these columns).

ALTER TABLE private.clients
  ADD COLUMN IF NOT EXISTS instagram text,
  ADD COLUMN IF NOT EXISTS tiktok text;

COMMENT ON COLUMN private.clients.instagram IS
  'Optional Instagram handle (@name) or profile URL. Captions use a normalized @handle.';
COMMENT ON COLUMN private.clients.tiktok IS
  'Optional TikTok handle (@name) or profile URL. Captions use a normalized @handle.';

CREATE OR REPLACE VIEW public.clients
WITH (security_invoker = true) AS
SELECT
  id,
  company_name,
  email,
  phone,
  street,
  zip_code,
  city,
  country,
  created_at,
  contact_first_name,
  contact_last_name,
  lexoffice_contact_id,
  contact_name,
  billing_address,
  lexoffice_id,
  contact_persons,
  billing_street,
  billing_city,
  billing_postal_code,
  billing_country,
  address_supplement,
  user_id,
  first_name,
  last_name,
  company_address,
  phone_number,
  is_approved,
  (
    SELECT assigned.tier
    FROM public.client_pricing_tiers AS assigned
    WHERE assigned.client_id = base.id
  ) AS pricing_tier,
  instagram,
  tiktok
FROM private.clients AS base;

COMMENT ON VIEW public.clients IS
  'CRM client profile. security_invoker so private.clients RLS applies. pricing_tier is read from client_pricing_tiers.';

CREATE OR REPLACE FUNCTION public.clients_view_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'private'
AS $function$
declare
  new_id uuid;
begin
  insert into private.clients (
    id, company_name, email, phone, street, zip_code, city, country, created_at,
    contact_first_name, contact_last_name, lexoffice_contact_id, contact_name,
    billing_address, lexoffice_id, contact_persons, billing_street, billing_city,
    billing_postal_code, billing_country, address_supplement, user_id,
    first_name, last_name, company_address, phone_number, is_approved,
    instagram, tiktok
  ) values (
    coalesce(new.id, gen_random_uuid()),
    new.company_name, new.email, new.phone, new.street, new.zip_code, new.city, new.country,
    coalesce(new.created_at, timezone('utc', now())),
    new.contact_first_name, new.contact_last_name, new.lexoffice_contact_id, new.contact_name,
    new.billing_address, new.lexoffice_id, coalesce(new.contact_persons, '[]'::jsonb),
    new.billing_street, new.billing_city, new.billing_postal_code, new.billing_country,
    new.address_supplement, new.user_id, new.first_name, new.last_name, new.company_address,
    new.phone_number, coalesce(new.is_approved, false),
    new.instagram, new.tiktok
  )
  returning id into new_id;

  if (auth.role() = 'service_role' or private.is_staff()) and new.pricing_tier is not null then
    if new.pricing_tier not in ('standard', 'legacy', 'corporate') then
      raise exception 'pricing_tier must be standard, legacy, or corporate';
    end if;
    insert into public.client_pricing_tiers (client_id, tier)
    values (new_id, new.pricing_tier);
  end if;

  new.id := new_id;
  new.pricing_tier := (
    select assigned.tier from public.client_pricing_tiers as assigned where assigned.client_id = new_id
  );
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.clients_view_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'private'
AS $function$
begin
  update private.clients
  set
    company_name = new.company_name,
    email = new.email,
    phone = new.phone,
    street = new.street,
    zip_code = new.zip_code,
    city = new.city,
    country = new.country,
    contact_first_name = new.contact_first_name,
    contact_last_name = new.contact_last_name,
    lexoffice_contact_id = new.lexoffice_contact_id,
    contact_name = new.contact_name,
    billing_address = new.billing_address,
    lexoffice_id = new.lexoffice_id,
    contact_persons = new.contact_persons,
    billing_street = new.billing_street,
    billing_city = new.billing_city,
    billing_postal_code = new.billing_postal_code,
    billing_country = new.billing_country,
    address_supplement = new.address_supplement,
    user_id = new.user_id,
    first_name = new.first_name,
    last_name = new.last_name,
    company_address = new.company_address,
    phone_number = new.phone_number,
    is_approved = new.is_approved,
    instagram = new.instagram,
    tiktok = new.tiktok
  where id = old.id;

  if auth.role() = 'service_role' or private.is_staff() then
    if new.pricing_tier is null then
      delete from public.client_pricing_tiers where client_id = old.id;
    elsif new.pricing_tier in ('standard', 'legacy', 'corporate') then
      insert into public.client_pricing_tiers (client_id, tier)
      values (old.id, new.pricing_tier)
      on conflict (client_id) do update
        set tier = excluded.tier, updated_at = now();
    else
      raise exception 'pricing_tier must be standard, legacy, or corporate';
    end if;
  end if;

  new.pricing_tier := (
    select assigned.tier from public.client_pricing_tiers as assigned where assigned.client_id = old.id
  );
  return new;
end;
$function$;

ALTER TABLE public.tasks
  ADD COLUMN IF NOT EXISTS instagram text,
  ADD COLUMN IF NOT EXISTS tiktok text;

COMMENT ON COLUMN public.tasks.instagram IS
  'Optional Instagram handle for this photoshoot booking. Overrides the client handle in social captions when set.';
COMMENT ON COLUMN public.tasks.tiktok IS
  'Optional TikTok handle for this photoshoot booking. Overrides the client handle in social captions when set.';

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS instagram text,
  ADD COLUMN IF NOT EXISTS tiktok text;

COMMENT ON COLUMN public.bookings.instagram IS
  'Optional Instagram handle on a website booking request. Visible only to the booking owner and staff (existing RLS).';
COMMENT ON COLUMN public.bookings.tiktok IS
  'Optional TikTok handle on a website booking request. Visible only to the booking owner and staff (existing RLS).';

NOTIFY pgrst, 'reload schema';
