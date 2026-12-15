import fs from "node:fs";
import path from "node:path";

import { NextResponse } from "next/server";

import { ComfyClientError, uploadBufferToComfy, usableLocalComfyInputDir } from "@/lib/comfy/comfyClient";
import { explainMissingConfig } from "@/lib/comfy/comfyErrors";
import { comfyUrlIsConfigured, comfyUrlIsLoopback, resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { assertPhotoEditStaff } from "@/lib/server/assertPhotoEditStaff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function sanitizeUploadName(rawName: string, mimeType: string): string {
  const normalized = rawName.trim().replace(/\\/g, "/");
  const base = normalized.split("/").filter(Boolean).at(-1) ?? "";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  const hasExt = /\.[a-z0-9]+$/i.test(cleaned);
  if (cleaned && hasExt && !cleaned.includes("..")) {
    return cleaned;
  }
  const ext = mimeType.includes("png")
    ? "png"
    : mimeType.includes("webp")
      ? "webp"
      : mimeType.includes("gif")
        ? "gif"
        : "jpg";
  const stem = cleaned.replace(/\.[^.]*$/, "") || `upload_image_${Date.now()}`;
  return `${stem}.${ext}`;
}

function writeLocalInput(bytes: Buffer, uploadName: string): string | null {
  const inputDir = usableLocalComfyInputDir();
  if (!inputDir) {
    return null;
  }
  const destination = path.join(inputDir, uploadName);
  if (!destination.toLowerCase().startsWith(inputDir.toLowerCase() + path.sep)) {
    return null;
  }
  fs.writeFileSync(destination, bytes);
  return uploadName;
}

export async function POST(request: Request) {
  const staff = await assertPhotoEditStaff();
  if (!staff.ok) {
    return NextResponse.json({ error: staff.error }, { status: staff.status });
  }

  try {
    const incoming = await request.formData();
    const image = incoming.get("image");
    const isBlob = typeof Blob !== "undefined" && image instanceof Blob;
    if (!isBlob || image.size === 0) {
      return NextResponse.json({ error: "An image file is required to upload to ComfyUI." }, { status: 400 });
    }

    const bytes = Buffer.from(await image.arrayBuffer());
    if (bytes.length === 0) {
      return NextResponse.json({ error: "The uploaded image is empty." }, { status: 400 });
    }

    const mimeType = image.type || "application/octet-stream";
    const rawName = image instanceof File && image.name.trim() ? image.name : "upload_image.png";
    const uploadName = sanitizeUploadName(rawName, mimeType);
    const baseUrl = resolveComfyBaseUrl();

    if (comfyUrlIsConfigured() && !comfyUrlIsLoopback(baseUrl)) {
      const name = await uploadBufferToComfy(bytes, uploadName);
      return NextResponse.json({ name });
    }

    if (comfyUrlIsLoopback(baseUrl)) {
      const localName = writeLocalInput(bytes, uploadName);
      if (localName) {
        return NextResponse.json({ name: localName });
      }
      if (comfyUrlIsConfigured() || baseUrl) {
        try {
          const name = await uploadBufferToComfy(bytes, uploadName);
          return NextResponse.json({ name });
        } catch (error) {
          if (error instanceof ComfyClientError) {
            return NextResponse.json({ error: error.failure.message }, { status: error.failure.httpStatus });
          }
          throw error;
        }
      }
    }

    const missing = explainMissingConfig();
    return NextResponse.json({ error: missing.message }, { status: missing.httpStatus });
  } catch (error) {
    if (error instanceof ComfyClientError) {
      return NextResponse.json({ error: error.failure.message }, { status: error.failure.httpStatus });
    }
    const message = error instanceof Error ? error.message : "Failed to upload the image to ComfyUI.";
    console.error("[comfy/upload-image]", message);
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
