import { timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { executeLexofficeContactBackfill } from "@/lib/server/runLexofficeContactBackfill";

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
  try {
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
