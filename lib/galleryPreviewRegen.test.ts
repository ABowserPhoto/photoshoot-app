import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  findFirstRawPreviewFileForWorkerTouch,
  isPreviewRegenSuperseded,
  isRawPreviewExtension,
  listPreviewStorageObjectNames,
  mergeTaskPreviewSignal,
  readNaturallySortedRawPreviewFiles,
  readRegenerateRequestedAt,
  shouldPersistGalleryPreviews,
  shouldQueuePreviewSyncFromTaskUpdate,
  shouldReuseExistingPreviewItem,
} from "./galleryPreviewRegen.mjs";

test("RAW preview matching includes camera RAW extensions and ignores rasters", () => {
  assert.equal(isRawPreviewExtension("IMG_0001.NEF"), true);
  assert.equal(isRawPreviewExtension("shot.cr3"), true);
  assert.equal(isRawPreviewExtension("frame.dng"), true);
  assert.equal(isRawPreviewExtension("preview.jpg"), false);
  assert.equal(isRawPreviewExtension("preview.jpeg"), false);
});

test("touchRawFolderForWorker helper finds the first naturally sorted RAW file", () => {
  const dir = mkdtempSync(join(tmpdir(), "raw-touch-"));
  writeFileSync(join(dir, "IMG_10.jpg"), "raster");
  writeFileSync(join(dir, "IMG_2.nef"), "raw");
  writeFileSync(join(dir, "IMG_10.CR2"), "raw");
  writeFileSync(join(dir, "notes.txt"), "ignore");

  assert.deepEqual(readNaturallySortedRawPreviewFiles(dir), ["IMG_2.nef", "IMG_10.CR2"]);
  assert.equal(findFirstRawPreviewFileForWorkerTouch(dir), "IMG_2.nef");
});

test("in-flight regeneration supersedes a stale persist when the token changes", () => {
  const started = "2026-12-22T10:00:00.000Z";
  const newer = "2026-12-22T10:01:00.000Z";

  assert.equal(readRegenerateRequestedAt({ regenerate_requested_at: started, items: [] }), started);
  assert.equal(isPreviewRegenSuperseded(started, started), false);
  assert.equal(isPreviewRegenSuperseded(started, newer), true);
  assert.equal(isPreviewRegenSuperseded(null, newer), true);
  assert.equal(shouldPersistGalleryPreviews(started, started), true);
  assert.equal(shouldPersistGalleryPreviews(started, newer), false);
});

test("existing DB preview items are reused only when the Storage object is present", () => {
  const existing = {
    chunkIndex: 0,
    firstFilename: "IMG_0001.nef",
    previewUrl: "https://example.test/previews/folder/img.jpg",
    storagePath: "Shoot_Folder/img.jpg",
  };

  assert.equal(shouldReuseExistingPreviewItem(existing, new Set(["img.jpg"])), true);
  assert.equal(shouldReuseExistingPreviewItem(existing, new Set(["other.jpg"])), false);
  assert.equal(shouldReuseExistingPreviewItem(existing, new Set()), false);
});

test("preview storage listing paginates past the default 100-object page", async () => {
  const objects = Array.from({ length: 153 }, (_, index) => ({ name: `chunk-${index}.jpg` }));
  const calls: Array<{ limit: number; offset: number }> = [];
  const supabase = {
    storage: {
      from() {
        return {
          async list(_prefix: string, options: { limit: number; offset: number }) {
            calls.push({ limit: options.limit, offset: options.offset });
            return {
              data: objects.slice(options.offset, options.offset + options.limit),
              error: null,
            };
          },
        };
      },
    },
  };

  const names = await listPreviewStorageObjectNames(supabase, "previews", "Shoot_Folder", 100);
  assert.equal(names.length, 153);
  assert.equal(names[0], "chunk-0.jpg");
  assert.equal(names[152], "chunk-152.jpg");
  assert.deepEqual(calls, [
    { limit: 100, offset: 0 },
    { limit: 100, offset: 100 },
  ]);
});

test("realtime handler queues preview sync when regenerate_requested_at changes", () => {
  const previous = {
    id: "task-1",
    local_folder_name: "Shoot_Folder",
    generate_gallery: true,
    gallery_previews: { items: [{ chunkIndex: 0 }] },
  };
  const next = {
    ...previous,
    gallery_previews: {
      items: [],
      regenerate_requested_at: "2026-12-22T12:00:00.000Z",
    },
  };

  assert.deepEqual(shouldQueuePreviewSyncFromTaskUpdate({ previous, next }), {
    queue: true,
    reason: "regenerate_requested_at",
    localFolderName: "Shoot_Folder",
  });
});

test("realtime handler queues preview sync when generate_gallery flips from false to true", () => {
  const previous = {
    id: "task-1",
    local_folder_name: "Shoot_Folder",
    generate_gallery: false,
    gallery_previews: { items: [] },
  };
  const next = {
    ...previous,
    generate_gallery: true,
  };

  assert.deepEqual(shouldQueuePreviewSyncFromTaskUpdate({ previous, next }), {
    queue: true,
    reason: "generate_gallery",
    localFolderName: "Shoot_Folder",
  });
});

test("realtime handler ignores unrelated task updates", () => {
  const previous = {
    id: "task-1",
    local_folder_name: "Shoot_Folder",
    generate_gallery: true,
    gallery_previews: { items: [], regenerate_requested_at: "2026-12-22T12:00:00.000Z" },
  };
  const next = {
    ...previous,
    generate_gallery: true,
  };

  assert.equal(shouldQueuePreviewSyncFromTaskUpdate({ previous, next }).queue, false);
});

test("incomplete replica-identity old rows can be merged with last-seen task state", () => {
  const lastSeen = {
    id: "task-1",
    local_folder_name: "Shoot_Folder",
    generate_gallery: false,
    gallery_previews: { items: [] },
  };
  const incomingOld = { id: "task-1" };
  const mergedPrevious = mergeTaskPreviewSignal(lastSeen, incomingOld);
  const next = {
    id: "task-1",
    local_folder_name: "Shoot_Folder",
    generate_gallery: true,
    gallery_previews: { items: [] },
  };

  assert.equal(mergedPrevious.generate_gallery, false);
  assert.equal(shouldQueuePreviewSyncFromTaskUpdate({ previous: mergedPrevious, next }).reason, "generate_gallery");
});
