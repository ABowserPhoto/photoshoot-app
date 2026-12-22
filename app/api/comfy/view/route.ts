import path from "node:path";

import { NextResponse } from "next/server";

import { contentTypeForFilename } from "@/lib/comfy/deliverComfyOutput";
import { resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { assertPhotoEditStaff } from "@/lib/server/assertPhotoEditStaff";
import { fetchWithTimeout } from "@/lib/server/fetchWithTimeout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function safeName(value: string | null): string | null {
  const name = value?.trim() ?? "";
  if (!name || name.includes("..") || /[\\/]/.test(name) || /^[a-zA-Z]:/.test(name)) {
    return null;
  }
  return name;
}

function safeSubfolder(value: string | null): string | null {
  const subfolder = (value ?? "").trim().replace(/\\/g, "/");
  if (!subfolder) {
    return "";
  }
  if (subfolder.split("/").some((part) => !part || part === "." || part === "..")) {
    return null;
  }
  return subfolder;
}

function attachmentFilename(filename: string): string {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base || "comfy-output";
}

export async function GET(request: Request) {
  const staff = await assertPhotoEditStaff();
  if (!staff.ok) {
    return NextResponse.json({ error: staff.error }, { status: staff.status });
  }

  const { searchParams } = new URL(request.url);
  const filename = safeName(searchParams.get("filename"));
  const subfolder = safeSubfolder(searchParams.get("subfolder"));
  const type = safeName(searchParams.get("type")) ?? "output";
  if (!filename || subfolder === null) {
    return NextResponse.json({ error: "A ComfyUI filename is required." }, { status: 400 });
  }
  if (type !== "output" && type !== "input" && type !== "temp") {
    return NextResponse.json({ error: "Invalid ComfyUI view type." }, { status: 400 });
  }

  const params = new URLSearchParams({
    filename,
    subfolder,
    type,
  });
  const headers = new Headers({ "cache-control": "no-store" });
  const range = request.headers.get("range");
  if (range) {
    headers.set("range", range);
  }

  let upstream: Response;
  try {
    upstream = await fetchWithTimeout(
      `${resolveComfyBaseUrl()}/view?${params.toString()}`,
      { headers, cache: "no-store" },
      120_000
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not reach ComfyUI.";
    return NextResponse.json({ error: message }, { status: 502 });
  }

  if (!upstream.ok && upstream.status !== 206) {
    return NextResponse.json(
      { error: `ComfyUI could not show that file (${upstream.status}).` },
      { status: upstream.status === 404 ? 404 : 502 }
    );
  }

  const download = searchParams.get("download") === "1";
  const outHeaders = new Headers();
  for (const key of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const value = upstream.headers.get(key);
    if (value) {
      outHeaders.set(key, value);
    }
  }
  if (!outHeaders.has("content-type")) {
    outHeaders.set("content-type", contentTypeForFilename(filename));
  }
  if (!outHeaders.has("accept-ranges")) {
    outHeaders.set("accept-ranges", "bytes");
  }
  outHeaders.set("cache-control", "private, no-store");
  const disposition = download ? "attachment" : "inline";
  outHeaders.set("content-disposition", `${disposition}; filename="${attachmentFilename(filename)}"`);

  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}
