import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getAuthRole } from "@/lib/server/getAuthRole";
import { scheduleSocialPosts, type ScheduleUpdateInput } from "@/lib/server/socialSchedule";

export const dynamic = "force-dynamic";

function serviceSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const key = serviceKey || anonKey;
  if (!url || !key) {
    return null;
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

export async function POST(request: NextRequest) {
  const auth = await getAuthRole();
  if (!auth.authenticated) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: ScheduleUpdateInput | { updates?: ScheduleUpdateInput[] };
  try {
    body = (await request.json()) as ScheduleUpdateInput | { updates?: ScheduleUpdateInput[] };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const updates = Array.isArray((body as { updates?: ScheduleUpdateInput[] }).updates)
    ? (body as { updates: ScheduleUpdateInput[] }).updates
    : [body as ScheduleUpdateInput];

  const supabase = serviceSupabase();
  if (!supabase) {
    return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  }

  const result = await scheduleSocialPosts(supabase, updates);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  return NextResponse.json({ ok: true, updated: result.updated, outcomes: result.outcomes });
}
