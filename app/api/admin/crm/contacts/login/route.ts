import { NextResponse } from "next/server";

import { assertModuleAccess } from "@/lib/server/assertModuleAccess";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BAN_DURATION = "876000h";

type LoginBody = {
  contactId?: unknown;
  email?: unknown;
  password?: unknown;
  action?: unknown;
};

async function detachSignupClient(
  supabase: NonNullable<ReturnType<typeof createSupabaseAdminClient>>,
  userId: string,
  companyId: string,
  keepAsAgencyLogin: boolean
) {
  const { data: linked } = await supabase
    .from("clients")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  const linkedId = typeof linked?.id === "string" ? linked.id : "";
  if (!linkedId) {
    return;
  }
  if (linkedId === companyId && keepAsAgencyLogin) {
    return;
  }
  const { error: clearError } = await supabase.from("clients").update({ user_id: null }).eq("id", linkedId);
  if (clearError) {
    throw new Error(clearError.message);
  }
  if (linkedId === companyId) {
    return;
  }
  const { count } = await supabase
    .from("tasks")
    .select("id", { count: "exact", head: true })
    .eq("client_id", linkedId);
  if (!count) {
    await supabase.from("clients").delete().eq("id", linkedId);
  }
}

export async function POST(request: Request) {
  const access = await assertModuleAccess("crm");
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  let body: LoginBody;
  try {
    body = (await request.json()) as LoginBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const contactId = typeof body.contactId === "string" ? body.contactId.trim() : "";
  const action = body.action === "disable" ? "disable" : body.action === "enable" ? "enable" : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!contactId || !action) {
    return NextResponse.json({ error: "contactId and action are required." }, { status: 400 });
  }

  const supabase = createSupabaseAdminClient();
  if (!supabase) {
    return NextResponse.json(
      { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
      { status: 503 }
    );
  }

  const { data: contact, error: contactError } = await supabase
    .from("contacts")
    .select("id, company_id, first_name, last_name, is_primary, user_id, login_disabled")
    .eq("id", contactId)
    .maybeSingle();
  if (contactError) {
    return NextResponse.json({ error: contactError.message }, { status: 400 });
  }
  if (!contact) {
    return NextResponse.json(
      { error: "Save the client before enabling a login for this contact." },
      { status: 404 }
    );
  }

  const companyId = typeof contact.company_id === "string" ? contact.company_id : "";
  const existingUserId = typeof contact.user_id === "string" ? contact.user_id : "";
  const name = [contact.first_name, contact.last_name].filter(Boolean).join(" ").trim();

  if (action === "disable") {
    if (!existingUserId) {
      return NextResponse.json({ ok: true, userId: null, loginDisabled: false });
    }
    const { error: banError } = await supabase.auth.admin.updateUserById(existingUserId, {
      ban_duration: BAN_DURATION,
    });
    if (banError) {
      return NextResponse.json({ error: banError.message }, { status: 400 });
    }
    const { error: flagError } = await supabase
      .from("contacts")
      .update({ login_disabled: true })
      .eq("id", contactId);
    if (flagError) {
      return NextResponse.json({ error: flagError.message }, { status: 400 });
    }
    return NextResponse.json({ ok: true, userId: existingUserId, loginDisabled: true });
  }

  if (existingUserId) {
    const { error: unbanError } = await supabase.auth.admin.updateUserById(existingUserId, {
      ban_duration: "none",
    });
    if (unbanError) {
      return NextResponse.json({ error: unbanError.message }, { status: 400 });
    }
    const { error: flagError } = await supabase
      .from("contacts")
      .update({ login_disabled: false })
      .eq("id", contactId);
    if (flagError) {
      return NextResponse.json({ error: flagError.message }, { status: 400 });
    }
    return NextResponse.json({ ok: true, userId: existingUserId, loginDisabled: false });
  }

  if (!email || !email.includes("@")) {
    return NextResponse.json({ error: "A valid email is required." }, { status: 400 });
  }
  if (password.length < 8) {
    return NextResponse.json({ error: "Password must be at least 8 characters." }, { status: 400 });
  }

  const { data: created, error: createError } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { role: "client", name },
  });
  if (createError || !created.user) {
    return NextResponse.json(
      { error: createError?.message ?? "Could not create the login." },
      { status: 400 }
    );
  }

  const userId = created.user.id;
  try {
    await detachSignupClient(supabase, userId, companyId, contact.is_primary === true);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not separate this login from another client.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const { error: profileError } = await supabase.from("profiles").upsert(
    {
      id: userId,
      email,
      role: "client",
      full_name: name || null,
    },
    { onConflict: "id" }
  );
  if (profileError) {
    return NextResponse.json({ error: profileError.message }, { status: 400 });
  }

  const { error: linkError } = await supabase
    .from("contacts")
    .update({ user_id: userId, login_disabled: false })
    .eq("id", contactId);
  if (linkError) {
    return NextResponse.json({ error: linkError.message }, { status: 400 });
  }

  return NextResponse.json({ ok: true, userId, loginDisabled: false });
}
