import { NextResponse } from "next/server";

import { deleteEditPreview, readEditPreview } from "@/lib/comfy/editPreviewStore";
import { assertPhotoEditStaff } from "@/lib/server/assertPhotoEditStaff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function previewIdFrom(request: Request): string {
  return new URL(request.url).searchParams.get("id")?.trim() ?? "";
}

export async function GET(request: Request) {
  const staff = await assertPhotoEditStaff();
  if (!staff.ok) {
    return NextResponse.json({ error: staff.error }, { status: staff.status });
  }
  const id = previewIdFrom(request);
  if (!id) {
    return NextResponse.json({ error: "Preview id is required." }, { status: 400 });
  }
  try {
    const preview = await readEditPreview(id);
    if (!preview) {
      return NextResponse.json({ error: "That preview is no longer available." }, { status: 404 });
    }
    return new NextResponse(new Uint8Array(preview.bytes), {
      status: 200,
      headers: {
        "Content-Type": preview.meta.mimeType || "application/octet-stream",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load the preview.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(request: Request) {
  const staff = await assertPhotoEditStaff();
  if (!staff.ok) {
    return NextResponse.json({ error: staff.error }, { status: staff.status });
  }
  const id = previewIdFrom(request);
  if (id) {
    await deleteEditPreview(id);
  }
  return NextResponse.json({ success: true });
}
