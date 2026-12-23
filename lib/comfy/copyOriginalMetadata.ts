import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { exiftoolPath } from "exiftool-vendored";

const execFileAsync = promisify(execFile);

/**
 * Copy EXIF and the color profile from the original onto the encoded edit.
 * Orientation is forced to normal because the pixels were already rotated.
 * Failure leaves the encoded file as-is.
 */
export async function copyOriginalMetadata(original: Buffer, encoded: Buffer, extension: string): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-exif-"));
  const ext = extension.startsWith(".") ? extension : `.${extension}`;
  const sourcePath = path.join(dir, `original${ext}`);
  const outputPath = path.join(dir, `edited${ext}`);
  try {
    fs.writeFileSync(sourcePath, original);
    fs.writeFileSync(outputPath, encoded);
    const binary = await exiftoolPath();
    await execFileAsync(binary, [
      "-TagsFromFile",
      sourcePath,
      "-all:all",
      "--Orientation",
      "--ThumbnailImage",
      "-Orientation=1",
      "-overwrite_original",
      outputPath,
    ]);
    return fs.readFileSync(outputPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : "metadata copy failed";
    console.warn(`[object-removal] Kept the edit without copied EXIF (${message}).`);
    return encoded;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
