import { timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import type { ExplicitLexofficeKind } from "@/lib/explicitLexofficeLink";
import { linkExplicitLexofficeClients } from "@/lib/server/linkExplicitLexofficeClients";
import { executeLexofficeContactBackfill } from "@/lib/server/runLexofficeContactBackfill";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function tokenMatches(provided: string, expected: string): boolean {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

/**
 * One-shot Lexware contact backfill. It stays dark unless BACKFILL_RUN_TOKEN is set
 * on the deployment. Dry run is the default; `?apply=1` writes.
 */
export async function POST(request: Request) {
  const expected = process.env.BACKFILL_RUN_TOKEN?.trim() ?? "";
  if (!expected) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const header = request.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!tokenMatches(bearer, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const apply = new URL(request.url).searchParams.get("apply") === "1";
  let explicitClients: Array<{ id: string; kind: ExplicitLexofficeKind }> | null = null;
  const rawBody = await request.text();
  if (rawBody.trim()) {
    try {
      const parsed = JSON.parse(rawBody) as { clients?: unknown };
      if (Array.isArray(parsed.clients)) {
        explicitClients = [];
        for (const item of parsed.clients) {
          if (!item || typeof item !== "object") {
            return NextResponse.json({ error: "Each client needs an id and a kind." }, { status: 400 });
          }
          const id = typeof (item as { id?: unknown }).id === "string" ? (item as { id: string }).id.trim() : "";
          const kind = (item as { kind?: unknown }).kind;
          if (!/^[0-9a-f-]{36}$/i.test(id) || (kind !== "company" && kind !== "person")) {
            return NextResponse.json({ error: "Each client needs an id and a kind of company or person." }, { status: 400 });
          }
          explicitClients.push({ id, kind });
        }
      }
    } catch {
      return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    }
  }

  try {
    if (explicitClients) {
      const supabase = createSupabaseAdminClient();
      if (!supabase) {
        return NextResponse.json(
          { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
          { status: 503 }
        );
      }
      const results = await linkExplicitLexofficeClients({
        dryRun: !apply,
        requests: explicitClients,
        supabase,
      });
      return NextResponse.json({ mode: apply ? "apply" : "dry-run", results });
    }
    const report = await executeLexofficeContactBackfill({ dryRun: !apply });
    return NextResponse.json(report);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      { error: message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 300) },
      { status: 500 }
    );
  }
}
