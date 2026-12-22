import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import chokidar from "chokidar";
import sharp from "sharp";

import { buildWatermarkedPreviewFile, assertReadableWatermark } from "../app/api/gallery/previewMagick.mjs";
import { fetchWithTimeout, toFetchErrorMessage } from "../lib/server/fetchWithTimeout.mjs";

import { buildLocalFolderNameFromTask } from "./localFolderName.mjs";
import { buildTimestampBracketsFromDir, normalizeTaskBracketSize } from "../lib/bracketGrouping.mjs";
import {
  RAW_PREVIEW_EXTENSIONS,
  isPreviewRegenSuperseded,
  listPreviewStorageObjectNames,
  mergeTaskPreviewSignal,
  previewStorageObjectIsPresent,
  readRegenerateRequestedAt,
  shouldQueuePreviewSyncFromTaskUpdate,
  shouldReuseExistingPreviewItem,
} from "../lib/galleryPreviewRegen.mjs";
import { sanitizeStoragePath } from "../lib/sanitizeStoragePath.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadWorkerEnvFiles() {
  const candidates = [
    process.env.PHOTOSHOOT_ENV_FILE?.trim(),
    path.resolve(process.cwd(), ".env.local"),
    path.resolve(process.cwd(), ".env.production"),
    path.resolve(__dirname, "..", ".env.local"),
    path.resolve(__dirname, "..", ".env.production"),
    path.resolve(__dirname, "..", "electron", "runtime", ".env.production"),
  ].filter(Boolean);

  const loaded = [];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    const result = dotenv.config({ path: candidate, override: false });
    if (!result.error) {
      loaded.push(candidate);
    }
  }

  if (loaded.length > 0) {
    console.info(`[worker] Loaded env file(s): ${loaded.join(" | ")}`);
  } else {
    console.warn(
      `[worker] No .env file found (cwd=${process.cwd()}, scriptDir=${__dirname}). Using inherited process env + defaults.`
    );
  }
}

loadWorkerEnvFiles();
const execFileAsync = promisify(execFile);

const FOLDER_POLL_INTERVAL_MS = 15 * 1000;
const PROCESSING_POLL_INTERVAL_MS = 5 * 60 * 1000;
const PREVIEW_FALLBACK_SYNC_INTERVAL_MS = 4 * 60 * 1000;
/** How often the local worker asks Next.js to publish due social_posts. */
const SOCIAL_PUBLISH_POLL_INTERVAL_MS = readPositiveIntEnv("SOCIAL_PUBLISH_POLL_INTERVAL_MS", 60 * 1000);
const LOCAL_PROCESS_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const SELECTS_DEBOUNCE_MS = readPositiveIntEnv("SELECTS_DEBOUNCE_MS", 8000);
const SELECTS_STABILITY_WAIT_MS = readPositiveIntEnv("SELECTS_STABILITY_WAIT_MS", 2500);
const SELECTS_STABILITY_MAX_PASSES = readPositiveIntEnv("SELECTS_STABILITY_MAX_PASSES", 8);

const AWAITING_FOLDER_STATUS = "awaiting_folder_creation";
const BOOKING_STATUS = "Booking";
const SELECTION_AVAILABLE_STATUS = "Selection Available";
const SELECTION_FAILED_STATUS = "Selection Failed";
const SELECTION_SYNCING_STATUS = "syncing_selection";
const SELECTION_SYNC_VALIDATION_ERROR_PATTERNS = [
  /no selected_chunk_indices in gallery_selection/i,
  /no selected raw files were copied to 2_selects/i,
];

const CLAIM_STATUS = "pending_processing";
const ACTIVE_STATUS = "Processing";
const READY_FOR_REVIEW_STATUS = "Ready for Review";
const PREVIEW_DEBOUNCE_MS = 1500;
const SELECTS_TRIGGER_EXTENSIONS = new Set([".nef", ".dng"]);
/** Capture One proxy/sidecar noise — never arm debounce for these. */
const CHOKIDAR_IGNORED_PATTERNS = [
  /(^|[\\/])\../,
  /\.cop$/i,
  /\.cof$/i,
  /\.psd$/i,
  /\.dng\.cop$/i,
];
const RAW_PREVIEW_TAGS = ["PreviewImage", "JpgFromRaw", "OtherImage", "ThumbnailImage"];

const DEFAULT_PHOTOS_ROOT = "D:\\Photos_2026";

/**
 * Root for shoot folders.
 * We allow env configuration, but enforce that the effective root remains under D:\Photos_2026.
 * COMFYUI_INPUT_DIR can live on another drive (e.g. F:) and must not affect shoot root resolution.
 */
function getShootFoldersRoot() {
  const fromBaseDir = process.env.BASE_DIR?.trim();
  const fromPhotosRoot = process.env.PHOTOS_ROOT?.trim();
  const configuredRoot = fromBaseDir || fromPhotosRoot || DEFAULT_PHOTOS_ROOT;

  const defaultResolved = path.resolve(DEFAULT_PHOTOS_ROOT);
  const configuredResolved = path.resolve(configuredRoot);
  const rel = path.relative(defaultResolved, configuredResolved);
  const isWithinDefaultRoot = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));

  if (!isWithinDefaultRoot) {
    console.warn(
      `[worker] Ignoring BASE_DIR/PHOTOS_ROOT="${configuredRoot}" because local task folders must stay under ${DEFAULT_PHOTOS_ROOT}.`
    );
    return DEFAULT_PHOTOS_ROOT;
  }

  return configuredResolved;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function readPositiveIntEnv(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const LOCAL_PROCESS_TIMEOUT_MS_EFFECTIVE = readPositiveIntEnv(
  "LOCAL_PROCESS_TIMEOUT_MS",
  LOCAL_PROCESS_TIMEOUT_MS
);
const PRIORITY_POLL_INTERVAL_MS = readPositiveIntEnv("WORKER_PRIORITY_POLL_INTERVAL_MS", 10 * 1000);
const RETRY_ATTEMPTS = readPositiveIntEnv("WORKER_RETRY_ATTEMPTS", 3);
const RETRY_BASE_MS = readPositiveIntEnv("WORKER_RETRY_BASE_MS", 500);
const PREVIEW_RETRY_ATTEMPTS = readPositiveIntEnv("PREVIEW_RETRY_ATTEMPTS", 3);
const PREVIEW_RETRY_BASE_MS = readPositiveIntEnv("PREVIEW_RETRY_BASE_MS", 500);
const COVER_THUMB_WIDTH = readPositiveIntEnv("COVER_THUMB_WIDTH", 600);
const WATERMARK_PATH = path.join(process.cwd(), "public", "watermark.png");
const SUPABASE_PREVIEWS_BUCKET = process.env.SUPABASE_PREVIEWS_BUCKET?.trim() || "previews";
const SUPABASE_FINALS_BUCKET = process.env.SUPABASE_FINALS_BUCKET?.trim() || "finals";
const COMFY_OUTPUT_DIR =
  process.env.COMFYUI_OUTPUT_DIR?.trim() ||
  "F:\\ComfyUI_windows_portable_nvidia\\ComfyUI_windows_portable\\ComfyUI\\output";
const COMFY_WAIT_TIMEOUT_MS = readPositiveIntEnv("COMFY_WAIT_TIMEOUT_MS", 90 * 60 * 1000);
/** Ceiling for the whole EXIF/grouping stage so the pipeline lock is always released. */
const BRACKET_GROUPING_TIMEOUT_MS = readPositiveIntEnv(
  "BRACKET_GROUPING_TIMEOUT_MS",
  10 * 60 * 1000
);

const previewSyncTimers = new Map();
const previewSyncInFlight = new Set();
const previewSyncPending = new Set();
const previewSyncAbort = new Set();
const lastTaskPreviewSignals = new Map();
let tasksPreviewRealtimeClient = null;
let tasksPreviewRealtimeChannel = null;
let tasksPreviewRealtimeReconnectTimer = null;
let tasksPreviewRealtimeStopped = false;
let tasksPreviewRealtimeAttempt = 0;
const selectsProcessTimers = new Map();
let rawWatcherStarted = false;
let selectsWatcherStarted = false;
let exiftoolPathPromise = null;
let lastSelectsTriggerAtMs = null;
let processingPipelineInFlight = false;
let activeMergeTaskId = null;
let activeMergeLocalFolder = null;
let activeMergePhase = null;

function setActiveMergeContext(taskId, localFolderName, phase) {
  activeMergeTaskId = taskId;
  activeMergeLocalFolder = localFolderName;
  activeMergePhase = phase;
}

function clearActiveMergeContext() {
  activeMergeTaskId = null;
  activeMergeLocalFolder = null;
  activeMergePhase = null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergedOutputIsUsable(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Already-selected brackets skip preview regen, which only knows one preview
 * filename. If 2_Selects only received that file, copy the rest of the matching
 * 1_Raw bracket so HDR still gets every exposure (typically 5).
 */
async function backfillSelectsBracketFilesFromRaw(taskRoot, taskBracketSize) {
  const rawDir = path.join(taskRoot, "1_Raw");
  const selectsDir = path.join(taskRoot, "2_Selects");
  if (!fs.existsSync(rawDir) || !fs.existsSync(selectsDir)) {
    return [];
  }

  const selectsNames = new Set(readNaturallySortedImageFiles(selectsDir).map((name) => lookupBasename(name)));
  if (selectsNames.size === 0) {
    return [];
  }

  const rawBrackets = await buildTimestampBracketsFromDir(rawDir, {
    taskBracketSize: groupingSizeForCopy(taskBracketSize),
  });
  const copied = [];
  for (const bracket of rawBrackets) {
    if (!bracket.some((name) => selectsNames.has(lookupBasename(name)))) {
      continue;
    }
    for (const name of bracket) {
      const key = lookupBasename(name);
      if (!key || selectsNames.has(key)) {
        continue;
      }
      const src = path.join(rawDir, name);
      const dest = path.join(selectsDir, name);
      if (!fs.existsSync(src)) {
        logWorkerSkip(name, "raw bracket sibling missing on disk while backfilling 2_Selects for merge");
        continue;
      }
      fs.copyFileSync(src, dest);
      selectsNames.add(key);
      copied.push(name);
      console.log(
        `[worker] Backfilled ${name} into 2_Selects so merge receives the full raw bracket (preview skip does not drop exposures).`
      );
    }
  }
  if (copied.length > 0) {
    console.log(`[worker] Backfilled ${copied.length} exposure(s) into 2_Selects before HDR merge:`, copied);
  }
  return copied;
}

/**
 * Returns the expected merged-output filename for a bracket, matching the
 * naming logic in app/services/processingEngine.ts `mergedOutputFileName`.
 * `bracketIndex` is 1-based (currentBracketIndex = photoIndex + 1).
 */
function mergedOutputFileName(firstFileInGroup, bracketIndex, totalBrackets) {
  const stem = path.basename(firstFileInGroup, path.extname(firstFileInGroup));
  const withoutFrameIndex = stem.replace(/_\d+$/i, "");
  if (totalBrackets <= 1) {
    return `${withoutFrameIndex}-merged.jpg`;
  }
  return `${withoutFrameIndex}-merged-${bracketIndex}.jpg`;
}

/**
 * Strict FS check: every bracket must have its expected JPEG under 3_Merged/.
 */
function verifyMergedOutputsExist(taskRoot, brackets) {
  const totalBrackets = brackets.length;
  const expected = [];
  const missing = [];
  const mergedDir = path.join(taskRoot, "3_Merged");

  for (let i = 0; i < totalBrackets; i += 1) {
    const firstFileInGroup = brackets[i]?.[0];
    if (!firstFileInGroup) {
      missing.push(`bracket-${i + 1}-empty`);
      continue;
    }
    const baseName = mergedOutputFileName(firstFileInGroup, i + 1, totalBrackets);
    expected.push(baseName);
    const outFile = path.join(mergedDir, baseName);
    if (!fs.existsSync(outFile)) {
      missing.push(baseName);
    }
  }

  return {
    ok: missing.length === 0 && expected.length === totalBrackets,
    expected,
    missing,
    expectedCount: expected.length,
    presentCount: expected.length - missing.length,
  };
}

function isRawPreviewFile(filePath) {
  return RAW_PREVIEW_EXTENSIONS.has(path.extname(String(filePath || "")).toLowerCase());
}

async function getExiftoolPath() {
  if (!exiftoolPathPromise) {
    exiftoolPathPromise = import("exiftool-vendored").then((module) => {
      const directExport = module?.exiftoolPath;
      const defaultExport = module?.default?.exiftoolPath;
      const exportValue = directExport ?? defaultExport;
      if (typeof exportValue === "function") {
        return exportValue();
      }
      if (typeof exportValue === "string" && exportValue.trim()) {
        return exportValue;
      }
      throw new Error(
        "exiftool-vendored did not expose exiftoolPath (expected a function or non-empty string)."
      );
    });
  }
  return exiftoolPathPromise;
}

async function extractEmbeddedRawPreviewBuffer(sourcePath) {
  const exiftoolPath = await getExiftoolPath();
  let lastError = null;
  for (const tag of RAW_PREVIEW_TAGS) {
    try {
      const { stdout } = await execFileAsync(exiftoolPath, ["-b", `-${tag}`, sourcePath], {
        windowsHide: true,
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
      });
      const previewBuffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""), "binary");
      if (previewBuffer.length > 0) {
        return previewBuffer;
      }
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `No embedded RAW preview found (${RAW_PREVIEW_TAGS.join(", ")}).${
      lastError instanceof Error ? ` Last error: ${lastError.message}` : ""
    }`
  );
}

/**
 * Nikon/Canon RAW embedded JPEGs are often stored with landscape pixel dimensions and
 * Orientation only on the parent RAW. Extracting `-PreviewImage` alone drops that tag,
 * so -auto-orient does nothing and portrait shots render sideways.
 */
async function readSourceOrientation(sourcePath) {
  try {
    const exiftoolPath = await getExiftoolPath();
    const { stdout } = await execFileAsync(
      exiftoolPath,
      ["-n", "-s3", "-Orientation", sourcePath],
      { windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const value = Number(String(stdout ?? "").trim());
    return Number.isFinite(value) && value >= 1 && value <= 8 ? value : 1;
  } catch {
    return 1;
  }
}

/** Map EXIF Orientation (1–8) to clockwise degrees for sharp.rotate(). */
function orientationToRotationDegrees(orientation) {
  switch (orientation) {
    case 3:
      return 180;
    case 6:
      return 90;
    case 8:
      return 270;
    default:
      return 0;
  }
}

/**
 * Bake parent-RAW Orientation into an extracted JPEG buffer (and honor any JPEG EXIF).
 * Prefer the embedded JPEG's own Orientation when present; otherwise apply the parent RAW tag.
 */
async function bakeOrientationIntoJpegBuffer(jpegBuffer, sourcePath) {
  const meta = await sharp(jpegBuffer, { failOn: "none" }).metadata();
  const jpegOrientation = Number(meta.orientation) || 1;

  if (jpegOrientation !== 1) {
    return sharp(jpegBuffer, { failOn: "none" })
      .rotate()
      .jpeg({ quality: 92, mozjpeg: true })
      .toBuffer();
  }

  const orientation = await readSourceOrientation(sourcePath);
  const degrees = orientationToRotationDegrees(orientation);
  const pipeline = sharp(jpegBuffer, { failOn: "none" });
  if (degrees !== 0) {
    pipeline.rotate(degrees);
  } else {
    pipeline.rotate();
  }
  return pipeline.jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}

async function resolvePreviewSourcePath(sourcePath, contextLabel) {
  const cleanupPaths = [];
  if (!isRawPreviewFile(sourcePath)) {
    return { inputPath: sourcePath, cleanupPaths };
  }

  try {
    const extractedPreview = await extractEmbeddedRawPreviewBuffer(sourcePath);
    const orientedPreview = await bakeOrientationIntoJpegBuffer(extractedPreview, sourcePath);
    const tempRawPreview = path.join(
      os.tmpdir(),
      `raw-preview-${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`
    );
    await fs.promises.writeFile(tempRawPreview, orientedPreview);
    cleanupPaths.push(tempRawPreview);
    console.info(
      `[worker] Extracted + oriented RAW preview for ${path.basename(sourcePath)} (${contextLabel}) via exiftool-vendored.`
    );
    return { inputPath: tempRawPreview, cleanupPaths };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[worker] RAW preview extraction failed for ${path.basename(sourcePath)} (${contextLabel}); skipping file.`,
      message
    );
    throw new Error(message);
  }
}

async function logExiftoolStartupStatus() {
  try {
    const exiftoolPath = await getExiftoolPath();
    console.info(`[worker] exiftool-vendored path resolved: ${exiftoolPath}`);
  } catch (error) {
    console.warn(
      "[worker] exiftool-vendored path check failed at startup. RAW preview extraction may be skipped.",
      error instanceof Error ? error.message : error
    );
  }
}

async function withRetry(label, fn, attempts = RETRY_ATTEMPTS) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const waitMs = RETRY_BASE_MS * 2 ** (attempt - 1);
        console.warn(`[worker] ${label} failed (attempt ${attempt}/${attempts}). Retrying in ${waitMs}ms.`);
        await sleep(waitMs);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${label} failed after ${attempts} attempts.`);
}

/**
 * Race a promise against a wall-clock deadline. Used for stages that must never
 * hang the merge pipeline (the underlying work may continue in the background).
 */
function withHardTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

async function withPreviewRetry(label, fn, attempts = PREVIEW_RETRY_ATTEMPTS) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (error && typeof error === "object" && error.code === "PREVIEW_REGEN_SUPERSEDED") {
        throw error;
      }
      if (attempt < attempts) {
        const waitMs = PREVIEW_RETRY_BASE_MS * 2 ** (attempt - 1);
        console.warn(`[worker] ${label} failed (attempt ${attempt}/${attempts}). Retrying in ${waitMs}ms.`);
        await sleep(waitMs);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${label} failed after ${attempts} attempts.`);
}

function getSupabaseClient() {
  const url = requiredEnv("NEXT_PUBLIC_SUPABASE_URL");
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!key) {
    throw new Error(
      "Missing SUPABASE_SERVICE_ROLE_KEY (preferred) or NEXT_PUBLIC_SUPABASE_ANON_KEY."
    );
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

async function claimTask(supabase, taskId) {
  return claimTaskForStatus(supabase, taskId, CLAIM_STATUS, ACTIVE_STATUS);
}

function isSelectionSyncValidationError(err) {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return SELECTION_SYNC_VALIDATION_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function isEditingLikeStatus(status) {
  const normalized = String(status ?? "")
    .trim()
    .toLowerCase();
  return normalized === "editing" || normalized === "processing";
}

function truncateProcessingError(message, maxLen = 2000) {
  const text = String(message ?? "").trim() || "Processing failed.";
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen - 1)}…`;
}

/**
 * Stop a running editing timer regardless of whether current status still
 * matches "Processing" exactly (status can drift to "Editing" or elsewhere).
 */
function buildEditingTimerStopPayload(currentTask) {
  const startedAt =
    typeof currentTask?.editing_started_at === "string" && currentTask.editing_started_at.trim()
      ? currentTask.editing_started_at.trim()
      : null;
  const startedAtMs = startedAt ? Date.parse(startedAt) : NaN;
  const elapsed = Number.isFinite(startedAtMs)
    ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
    : 0;
  const prevTotal = Number(currentTask?.total_editing_seconds ?? 0);
  return {
    editing_started_at: null,
    total_editing_seconds: prevTotal + elapsed,
    elapsedSeconds: elapsed,
  };
}

function applyEditingTimerStopIfNeeded(updatePayload, currentTask, nextStatus) {
  const currentStatus = typeof currentTask?.status === "string" ? currentTask.status : "";
  const timerRunning =
    typeof currentTask?.editing_started_at === "string" &&
    currentTask.editing_started_at.trim().length > 0;
  const leavingActive =
    !isEditingLikeStatus(nextStatus) && (isEditingLikeStatus(currentStatus) || timerRunning);

  if (!leavingActive) {
    return null;
  }

  const stop = buildEditingTimerStopPayload(currentTask);
  updatePayload.editing_started_at = stop.editing_started_at;
  updatePayload.total_editing_seconds = stop.total_editing_seconds;
  return stop;
}

async function resolveSelectionSyncFailure(supabase, taskId, err) {
  const validationError = isSelectionSyncValidationError(err);
  const nextStatus = validationError ? SELECTION_FAILED_STATUS : SELECTION_AVAILABLE_STATUS;
  const message = err instanceof Error ? err.message : String(err ?? "Selection sync failed.");
  const extras = validationError
    ? { processing_error: truncateProcessingError(`Selection sync failed: ${message}`) }
    : {};

  await withRetry(
    `${validationError ? "mark Selection Failed" : "restore Selection Available"} for task ${taskId}`,
    async () => finalizeTask(supabase, taskId, nextStatus, extras)
  );

  console.warn(
    `[worker] Task ${taskId} set to ${nextStatus} after selection sync failure (${validationError ? "validation" : "transient"}).`
  );
}

async function claimTaskForStatus(supabase, taskId, fromStatus, toStatus) {
  const updatePayload = { status: toStatus };

  // Stamp the editing timer when the task enters the Processing (merge) phase.
  if (toStatus === ACTIVE_STATUS) {
    updatePayload.editing_started_at = new Date().toISOString();
    updatePayload.processing_error = null;
  }

  const { data, error } = await withRetry(
    `claim task ${taskId} (${fromStatus} -> ${toStatus})`,
    async () =>
      supabase
        .from("tasks")
        .update(updatePayload)
        .eq("id", taskId)
        .eq("status", fromStatus)
        .select("id")
        .limit(1)
  );

  if (error) {
    throw new Error(`Failed to claim task ${taskId}: ${error.message}`);
  }
  return (data ?? []).length > 0;
}

function isImageFile(fileName) {
  return [
    ".jpg",
    ".jpeg",
    ".png",
    ".tif",
    ".tiff",
    ".webp",
    ".bmp",
    ".gif",
    ".heic",
    ".heif",
    ".nef",
    ".arw",
    ".cr2",
    ".cr3",
    ".dng",
    ".raf",
    ".rw2",
    ".orf",
  ].includes(path.extname(fileName).toLowerCase());
}

function isPreviewSourceFile(fileName) {
  const normalized = String(fileName || "").toLowerCase();
  if (!normalized || normalized === ".ds_store" || normalized === "thumbs.db") {
    return false;
  }
  return isImageFile(normalized);
}

function isWatcherIgnoredPath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  return CHOKIDAR_IGNORED_PATTERNS.some((pattern) => pattern.test(normalized));
}

function isSelectsWatcherTriggerFile(filePath) {
  if (!filePath || isWatcherIgnoredPath(filePath)) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  return SELECTS_TRIGGER_EXTENSIONS.has(ext);
}

function isRawWatcherTriggerFile(filePath) {
  if (!filePath || isWatcherIgnoredPath(filePath)) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  return RAW_PREVIEW_EXTENSIONS.has(ext);
}

function createShootFolderWatcherOptions() {
  return {
    ignoreInitial: false,
    awaitWriteFinish: {
      stabilityThreshold: 2500,
      pollInterval: 100,
    },
    usePolling: true,
    ignored: (watchedPath) => isWatcherIgnoredPath(watchedPath),
  };
}

function normalizePreviewPreference(value) {
  if (value === "middle" || value === "last") {
    return value;
  }
  return "first";
}

function resolvePreviewSourceFilename(bracket, preference) {
  if (!Array.isArray(bracket) || bracket.length === 0) {
    return null;
  }
  const fileNames = bracket.filter((entry) => typeof entry === "string");
  if (fileNames.length === 0) {
    return null;
  }

  let preferredIndex = 0;
  if (preference === "middle") {
    preferredIndex = Math.floor(fileNames.length / 2);
  } else if (preference === "last") {
    preferredIndex = fileNames.length - 1;
  }

  // Bounds guard to prevent crashes if bracket content is unexpected.
  if (preferredIndex < 0 || preferredIndex >= fileNames.length) {
    preferredIndex = 0;
  }

  const preferredFile = fileNames[preferredIndex];
  if (preferredFile && isPreviewSourceFile(preferredFile)) {
    return preferredFile;
  }

  return fileNames.find((name) => isPreviewSourceFile(name)) ?? null;
}

function safePreviewStem(localFolderName, firstFilename, chunkIndex) {
  const stem = `${localFolderName}_${chunkIndex}_${path.basename(firstFilename, path.extname(firstFilename))}`;
  return stem.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function buildPreviewStoragePath(localFolderName, firstFilename, chunkIndex) {
  return sanitizeStoragePath(
    `${localFolderName}/${safePreviewStem(localFolderName, firstFilename, chunkIndex)}.jpg`
  );
}

function getPreviewPublicUrl(supabase, storagePath) {
  const { data } = supabase.storage.from(SUPABASE_PREVIEWS_BUCKET).getPublicUrl(storagePath);
  return data?.publicUrl ?? "";
}

async function previewObjectExistsInStorage(supabase, storagePath) {
  const lastSlash = storagePath.lastIndexOf("/");
  const folder = lastSlash >= 0 ? storagePath.slice(0, lastSlash) : "";
  const fileName = lastSlash >= 0 ? storagePath.slice(lastSlash + 1) : storagePath;
  const { data, error } = await supabase.storage.from(SUPABASE_PREVIEWS_BUCKET).list(folder, {
    limit: 1000,
  });
  if (error) {
    return false;
  }
  const wanted = lookupBasename(fileName);
  return (data ?? []).some((entry) => lookupBasename(entry.name) === wanted);
}

function readNaturallySortedImageFiles(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isImageFile(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
}

function normalizeLookupPath(value) {
  return String(value ?? "")
    .trim()
    .replace(/\\/g, "/")
    .toLowerCase();
}

function lookupBasename(value) {
  const normalized = normalizeLookupPath(value).replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function logWorkerSkip(filename, reason) {
  console.log(`[Worker Skip] Skipping ${filename}: Reason = ${reason}`);
}

function chunkSourceFiles(chunk) {
  return Array.isArray(chunk) ? chunk.filter((name) => typeof name === "string" && name.trim()) : [];
}

function buildDirBasenameLookup(dir) {
  const map = new Map();
  if (!fs.existsSync(dir)) {
    return map;
  }
  for (const name of fs.readdirSync(dir)) {
    const key = lookupBasename(name);
    if (key) {
      map.set(key, name);
    }
  }
  return map;
}

function resolveNameInLookup(lookup, wanted) {
  const key = lookupBasename(wanted);
  if (!key) {
    return null;
  }
  return lookup.get(key) ?? null;
}

/**
 * When a booking/gallery saved bracket_size=3, timestamp grouping still sees 5-frame
 * cycles (gap + EV). Warn instead of silently copying only 3 files per scene.
 * Grouping with 7 still splits true 3-brackets on gap/EV, so genuine 3-shot work is unchanged.
 */
function groupingSizeForCopy(taskBracketSize) {
  const booked = normalizeTaskBracketSize(taskBracketSize);
  return booked === 3 ? 7 : taskBracketSize;
}

function warnIfBookedBracketMismatch(taskBracketSize, chunks, contextLabel) {
  const booked = normalizeTaskBracketSize(taskBracketSize);
  if (booked !== 3) {
    return;
  }
  const fiveCount = chunks.filter((chunk) => chunk.length === 5).length;
  const sevenCount = chunks.filter((chunk) => chunk.length === 7).length;
  if (fiveCount === 0 && sevenCount === 0) {
    return;
  }
  console.warn(
    `[worker] BRACKET SIZE MISMATCH in ${contextLabel}: task.bracket_size=3 but grouping detected ` +
      `${fiveCount} five-frame chunk(s)` +
      (sevenCount ? ` and ${sevenCount} seven-frame chunk(s)` : "") +
      `. This shoot was likely captured as 5-bracket while the gallery/booking stored 3. ` +
      `Copy/merge will keep the detected full chunks so frames are not dropped. Update tasks.bracket_size to 5.`
  );
}

function parseSelectionPayload(raw) {
  const payload = raw && typeof raw === "object" ? raw : {};
  const selectedChunkIndices = Array.from(
    new Set(
      (Array.isArray(payload.selected_chunk_indices) ? payload.selected_chunk_indices : [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 0)
    )
  ).sort((a, b) => a - b);
  const selectedFiles = (Array.isArray(payload.selected_files) ? payload.selected_files : [])
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());
  const forceRemerge = payload.force_remerge === true || payload.forceRemerge === true;
  return { selectedChunkIndices, selectedFiles, forceRemerge };
}

function parsePreviewItems(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return items
    .map((item) => {
      if (!item || typeof item !== "object") {
        return null;
      }
      const chunkIndex = Number(item.chunkIndex);
      const firstFilename =
        typeof item.firstFilename === "string"
          ? item.firstFilename
          : typeof item.middleFilename === "string"
            ? item.middleFilename
            : "";
      const previewUrl = typeof item.previewUrl === "string" ? item.previewUrl : "";
      const storagePath = typeof item.storagePath === "string" ? item.storagePath : "";
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !firstFilename || !previewUrl || !storagePath) {
        return null;
      }
      return { chunkIndex, firstFilename, previewUrl, storagePath };
    })
    .filter(Boolean);
}

function galleryPreviewsNeedsDbSync(raw) {
  if (raw == null) {
    return true;
  }
  return parsePreviewItems(raw).length === 0;
}

/**
 * Clean Kanban cover: same RAW extract + Orientation bake as gallery previews,
 * then ImageMagick -auto-orient + resize (no watermark).
 */
async function buildCoverThumbnailBuffer(sourcePath) {
  const { inputPath, cleanupPaths } = await resolvePreviewSourcePath(sourcePath, "cover-thumbnail");
  const tmpBase = path.join(os.tmpdir(), `cover-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const tempOutput = `${tmpBase}-out.jpg`;
  cleanupPaths.push(tempOutput);

  try {
    await execFileAsync(
      "magick",
      [
        inputPath,
        "-auto-orient",
        "-resize",
        `${COVER_THUMB_WIDTH}x${COVER_THUMB_WIDTH}>`,
        "-auto-level",
        "-modulate",
        "102,112,100",
        "-contrast-stretch",
        "0.3%x0.3%",
        "-quality",
        "82",
        tempOutput,
      ],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }
    );
    return await fs.promises.readFile(tempOutput);
  } finally {
    await Promise.all(cleanupPaths.map((filePath) => fs.promises.unlink(filePath).catch(() => {})));
  }
}

async function buildPreviewBuffer(sourcePath, photoshootType = "") {
  await assertReadableWatermark(WATERMARK_PATH);

  const { inputPath, cleanupPaths } = await resolvePreviewSourcePath(sourcePath, "gallery-preview");
  const tempOutput = path.join(
    os.tmpdir(),
    `gallery-preview-${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`
  );
  cleanupPaths.push(tempOutput);

  try {
    await buildWatermarkedPreviewFile({
      sourceFilePath: inputPath,
      watermarkPath: WATERMARK_PATH,
      previewOutputPath: tempOutput,
      photoshootType,
    });
    return await fs.promises.readFile(tempOutput);
  } finally {
    await Promise.all(cleanupPaths.map((filePath) => fs.promises.unlink(filePath).catch(() => {})));
  }
}

async function uploadPreviewBuffer(supabase, params) {
  const storagePath = buildPreviewStoragePath(
    params.localFolderName,
    params.firstFilename,
    params.chunkIndex
  );
  await withPreviewRetry(`upload preview ${storagePath}`, async () => {
    const { error } = await supabase.storage.from(SUPABASE_PREVIEWS_BUCKET).upload(storagePath, params.buffer, {
      upsert: true,
      contentType: "image/jpeg",
      cacheControl: "3600",
    });
    if (error) {
      throw new Error(error.message);
    }
  });
  return { storagePath, previewUrl: getPreviewPublicUrl(supabase, storagePath) };
}

async function readLatestGalleryPreviews(supabase, taskId) {
  const { data, error } = await supabase
    .from("tasks")
    .select("gallery_previews")
    .eq("id", taskId)
    .maybeSingle();
  if (error) {
    throw new Error(error.message);
  }
  return data?.gallery_previews ?? null;
}

async function persistGalleryPreviews(supabase, taskId, chunks, nextItems, bracketSize, startedRegenToken) {
  const latestGalleryPreviews = await readLatestGalleryPreviews(supabase, taskId);
  const latestRegenToken = readRegenerateRequestedAt(latestGalleryPreviews);
  if (isPreviewRegenSuperseded(startedRegenToken, latestRegenToken)) {
    const error = new Error(
      `Preview persist superseded for task ${taskId}: regenerate_requested_at changed from ${startedRegenToken ?? "none"} to ${latestRegenToken}.`
    );
    error.code = "PREVIEW_REGEN_SUPERSEDED";
    throw error;
  }

  await withPreviewRetry(`persist gallery_previews for task ${taskId}`, async () => {
    const latestBeforeWrite = await readLatestGalleryPreviews(supabase, taskId);
    const tokenBeforeWrite = readRegenerateRequestedAt(latestBeforeWrite);
    if (isPreviewRegenSuperseded(startedRegenToken, tokenBeforeWrite)) {
      const error = new Error(
        `Preview persist superseded for task ${taskId}: regenerate_requested_at changed from ${startedRegenToken ?? "none"} to ${tokenBeforeWrite}.`
      );
      error.code = "PREVIEW_REGEN_SUPERSEDED";
      throw error;
    }
    const { error } = await supabase
      .from("tasks")
      .update({
        gallery_previews: {
          updated_at: new Date().toISOString(),
          bracket_size: bracketSize ?? chunks[0]?.length ?? null,
          items: nextItems,
        },
      })
      .eq("id", taskId);
    if (error) {
      throw new Error(error.message);
    }
  });
  console.info(
    `[worker] Persisted gallery_previews for task ${taskId}: ${nextItems.length} item(s).`
  );
}

async function ensureCoverImageOnce(supabase, taskRow, rawDir, chunks) {
  const existing = taskRow.cover_image_url;
  if (existing != null && String(existing).trim()) {
    return;
  }
  if (!chunks.length) {
    return;
  }

  const previewPreference = normalizePreviewPreference(taskRow.preview_preference);
  const taskId = String(taskRow.id);

  for (const chunk of chunks) {
    const firstFilename = resolvePreviewSourceFilename(chunk, previewPreference);
    if (!firstFilename) {
      continue;
    }
    const sourcePath = path.join(rawDir, firstFilename);
    if (!fs.existsSync(sourcePath)) {
      continue;
    }

    try {
      const buffer = await withPreviewRetry(`cover thumbnail ${taskId}`, async () =>
        buildCoverThumbnailBuffer(sourcePath)
      );
      const storagePath = sanitizeStoragePath(`cover_${taskId}.jpg`);
      await withPreviewRetry(`upload cover ${storagePath}`, async () => {
        const { error } = await supabase.storage.from(SUPABASE_PREVIEWS_BUCKET).upload(storagePath, buffer, {
          upsert: true,
          contentType: "image/jpeg",
          cacheControl: "3600",
        });
        if (error) {
          throw new Error(error.message);
        }
      });
      const publicUrl = getPreviewPublicUrl(supabase, storagePath);
      if (!publicUrl) {
        throw new Error(`Missing public URL for cover ${storagePath}`);
      }
      // Bust CDN/browser cache so regenerated upright covers replace sideways ones.
      const cacheBustedUrl = `${publicUrl}${publicUrl.includes("?") ? "&" : "?"}t=${Date.now()}`;

      await withPreviewRetry(`set cover_image_url for task ${taskId}`, async () => {
        const { error } = await supabase.from("tasks").update({ cover_image_url: cacheBustedUrl }).eq("id", taskId);
        if (error) {
          throw new Error(error.message);
        }
      });
      console.info(`[worker] Cover image set for task ${taskId} from ${firstFilename}`);
      return;
    } catch (err) {
      console.warn(
        `[worker] Cover candidate skipped for task ${taskId} (${firstFilename}):`,
        err instanceof Error ? err.message : err
      );
    }
  }

  console.warn(`[worker] Could not set cover image for task ${taskId}: no usable source file in 1_Raw.`);
}

async function syncTaskPreviews(supabase, taskRow) {
  const localFolderName = String(taskRow.local_folder_name ?? "").trim();
  if (!localFolderName) {
    return;
  }

  const base = path.join(getShootFoldersRoot(), localFolderName);
  const rawDir = path.join(base, "1_Raw");
  if (!fs.existsSync(rawDir)) {
    return;
  }

  const chunks = await buildTimestampBracketsFromDir(rawDir, {
    taskBracketSize: taskRow.bracket_size ?? null,
  });

  // Kanban cover is independent of the client preview gallery opt-out.
  await ensureCoverImageOnce(supabase, taskRow, rawDir, chunks).catch((err) => {
    console.warn(
      `[worker] Cover image skipped for task ${taskRow.id}:`,
      err instanceof Error ? err.message : err
    );
  });

  // Opt-out: booking asked not to generate client gallery previews.
  // Cover is already set; return before the watermark/upload loop so folder watchers never get stuck.
  if (taskRow.generate_gallery === false) {
    console.info(
      `[worker] Skipping gallery preview generation for folder [${localFolderName}] (task ${taskRow.id}): generate_gallery=false.`
    );
    return;
  }

  const photoshootType =
    typeof taskRow.photoshoot_type === "string" ? taskRow.photoshoot_type.trim() : "";

  const previewPreference = normalizePreviewPreference(taskRow.preview_preference);
  const forceGalleryPreviewDbSync = galleryPreviewsNeedsDbSync(taskRow.gallery_previews);
  const { selectedChunkIndices } = parseSelectionPayload(taskRow.gallery_selection);
  const selectedChunkSet = new Set(selectedChunkIndices);
  const nextItems = [];
  let processedCount = 0;
  let skippedCount = 0;
  let selectedSkippedCount = 0;
  let failedCount = 0;
  let reusedFromStorageCount = 0;

  const existingPreviewItems = parsePreviewItems(taskRow.gallery_previews);
  const startedRegenToken = readRegenerateRequestedAt(taskRow.gallery_previews);
  let storageObjectNames = new Set();
  try {
    const listedNames = await listPreviewStorageObjectNames(
      supabase,
      SUPABASE_PREVIEWS_BUCKET,
      sanitizeStoragePath(localFolderName)
    );
    storageObjectNames = new Set(listedNames);
  } catch (error) {
    console.warn(
      `[worker] Could not list preview Storage objects for ${localFolderName}; missing objects will be re-rendered:`,
      error instanceof Error ? error.message : error
    );
  }

  const supersededResult = async () => {
    if (previewSyncAbort.has(localFolderName)) {
      return true;
    }
    try {
      const latestGalleryPreviews = await readLatestGalleryPreviews(supabase, taskRow.id);
      return isPreviewRegenSuperseded(
        startedRegenToken,
        readRegenerateRequestedAt(latestGalleryPreviews)
      );
    } catch (error) {
      console.warn(
        `[worker] Could not re-check regenerate token for task ${taskRow.id}:`,
        error instanceof Error ? error.message : error
      );
      return previewSyncAbort.has(localFolderName);
    }
  };

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    if (await supersededResult()) {
      console.info(
        `[worker] Aborting stale preview sync for folder [${localFolderName}] (task ${taskRow.id}): a newer regeneration was requested.`
      );
      return { superseded: true };
    }

    const chunk = chunks[chunkIndex];
    if (selectedChunkSet.has(chunkIndex)) {
      // Keep historical selection, but do not regenerate selected previews.
      // Still persist the existing preview row so gallery_previews is not wiped.
      const existing = existingPreviewItems.find((item) => item.chunkIndex === chunkIndex);
      const skippedName =
        existing?.firstFilename ||
        resolvePreviewSourceFilename(chunk, previewPreference) ||
        chunk?.[0] ||
        `chunk-${chunkIndex}`;
      const selectedPreviewStillInStorage = shouldReuseExistingPreviewItem(existing, storageObjectNames);
      if (selectedPreviewStillInStorage) {
        logWorkerSkip(
          skippedName,
          `already selected (preview regen skipped, chunk ${chunkIndex}; does not skip merge)`
        );
        // Preview regen stops here. Keep every exposure on the preview row so a later
        // selection/merge still receives the full bracket, not just the preview file.
        const sourceFiles = chunkSourceFiles(chunk);
        nextItems.push({
          ...existing,
          sourceFiles,
        });
        console.log(
          `[worker] Preview skip kept ${sourceFiles.length} raw file(s) for chunk ${chunkIndex} (merge still uses this full list):`,
          sourceFiles
        );
        selectedSkippedCount += 1;
        continue;
      }
      console.info(
        `[worker] Selected preview for chunk ${chunkIndex} is missing from Storage; re-rendering ${skippedName}.`
      );
    }

    const firstFilename = resolvePreviewSourceFilename(chunk, previewPreference);
    if (!firstFilename) {
      logWorkerSkip(
        `chunk-${chunkIndex}`,
        `no valid source file for preview_preference="${previewPreference}"`
      );
      skippedCount += 1;
      continue;
    }

    const storagePath = buildPreviewStoragePath(localFolderName, firstFilename, chunkIndex);

    try {
      if (!forceGalleryPreviewDbSync && !startedRegenToken) {
        const existing = existingPreviewItems.find((item) => item.chunkIndex === chunkIndex);
        if (
          existing &&
          lookupBasename(existing.firstFilename) === lookupBasename(firstFilename) &&
          normalizeLookupPath(existing.storagePath) === normalizeLookupPath(storagePath) &&
          existing.previewUrl &&
          shouldReuseExistingPreviewItem(existing, storageObjectNames)
        ) {
          const previewUrl = getPreviewPublicUrl(supabase, storagePath) || existing.previewUrl;
          nextItems.push({
            chunkIndex,
            firstFilename,
            previewUrl,
            storagePath,
            sourceFiles: chunkSourceFiles(chunk),
          });
          processedCount += 1;
          continue;
        }
      }

      const previewAlreadyInStorage =
        !startedRegenToken &&
        (previewStorageObjectIsPresent(storagePath, storageObjectNames) ||
          (await previewObjectExistsInStorage(supabase, storagePath)));
      if (previewAlreadyInStorage) {
        const previewUrl = getPreviewPublicUrl(supabase, storagePath);
        if (previewUrl) {
          nextItems.push({
            chunkIndex,
            firstFilename,
            previewUrl,
            storagePath,
            sourceFiles: chunkSourceFiles(chunk),
          });
          processedCount += 1;
          reusedFromStorageCount += 1;
          continue;
        }
      }

      const sourcePath = path.join(rawDir, firstFilename);
      const previewBuffer = await withPreviewRetry(`render preview ${localFolderName}/${firstFilename}`, async () =>
        buildPreviewBuffer(sourcePath, photoshootType)
      );
      const uploaded = await uploadPreviewBuffer(supabase, {
        localFolderName,
        chunkIndex,
        firstFilename,
        buffer: previewBuffer,
      });
      if (!uploaded.previewUrl) {
        throw new Error(`Missing public URL for uploaded preview ${uploaded.storagePath}`);
      }
      nextItems.push({
        chunkIndex,
        firstFilename,
        previewUrl: uploaded.previewUrl,
        storagePath: uploaded.storagePath,
        sourceFiles: chunkSourceFiles(chunk),
      });
      processedCount += 1;
    } catch (error) {
      failedCount += 1;
      logWorkerSkip(
        firstFilename,
        `preview render/upload error: ${error instanceof Error ? error.message : error}`
      );
    }
  }

  nextItems.sort((a, b) => a.chunkIndex - b.chunkIndex);

  const rawImageCount = readNaturallySortedImageFiles(rawDir).length;
  if (nextItems.length === 0 && rawImageCount > 0 && chunks.length === 0) {
    console.warn(
      `[worker] Skipping gallery_previews persist for task ${taskRow.id}: ${rawImageCount} image(s) in 1_Raw but bracket grouping returned 0 chunks.`
    );
    return;
  }

  if (await supersededResult()) {
    console.info(
      `[worker] Skipping stale gallery_previews persist for folder [${localFolderName}] (task ${taskRow.id}): a newer regeneration was requested.`
    );
    return { superseded: true };
  }

  try {
    await persistGalleryPreviews(
      supabase,
      taskRow.id,
      chunks,
      nextItems,
      taskRow.bracket_size ?? null,
      startedRegenToken
    );
  } catch (error) {
    if (error && typeof error === "object" && error.code === "PREVIEW_REGEN_SUPERSEDED") {
      console.info(
        `[worker] Aborted stale gallery_previews persist for task ${taskRow.id} (folder ${localFolderName}).`
      );
      return { superseded: true };
    }
    console.warn(
      `[worker] gallery_previews persist failed for task ${taskRow.id} (folder ${localFolderName}); merge pipeline unaffected:`,
      error instanceof Error ? error.message : error
    );
  }
  console.info(
    `[worker] Preview sync [${localFolderName}] complete. Processed: ${processedCount} | Skipped: ${skippedCount} | SelectedSkipped: ${selectedSkippedCount} (preview regen only, merge still runs) | Failed: ${failedCount} | ReusedFromStorage: ${reusedFromStorageCount} | DbItems: ${nextItems.length}`
  );
  return { superseded: false };
}

async function syncPreviewsForLocalFolder(localFolderName) {
  if (previewSyncInFlight.has(localFolderName)) {
    previewSyncPending.add(localFolderName);
    return;
  }

  // Bracket grouping is in-memory now, but preview sync still shells out to
  // exiftool once per RAW to extract the embedded JPEG. Running that alongside
  // a merge competes for CPU and disk, so defer and let the periodic fallback
  // sync pick this folder up once the merge finishes.
  if (isMergePipelineBusy()) {
    console.info(
      `[worker] Deferring preview sync for ${localFolderName}: merge pipeline is busy.`
    );
    return;
  }

  previewSyncInFlight.add(localFolderName);
  try {
    do {
      previewSyncPending.delete(localFolderName);
      previewSyncAbort.delete(localFolderName);

      const supabase = getSupabaseClient();
      const { data, error } = await supabase
        .from("tasks")
        .select("id, local_folder_name, gallery_selection, gallery_previews, cover_image_url, preview_preference, photoshoot_type, generate_gallery, bracket_size")
        .eq("local_folder_name", localFolderName)
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) {
        console.error(`[worker] Failed to find task for folder ${localFolderName}:`, error.message);
        return;
      }
      if (!data) {
        return;
      }
      rememberTaskPreviewSignal(data);
      try {
        const result = await syncTaskPreviews(supabase, data);
        if (result?.superseded) {
          previewSyncPending.add(localFolderName);
        }
      } catch (error) {
        console.warn(
          `[worker] Preview sync failed for folder ${localFolderName}; merge pipeline unaffected:`,
          error instanceof Error ? error.message : error
        );
      }
    } while (previewSyncPending.has(localFolderName));
  } finally {
    previewSyncInFlight.delete(localFolderName);
  }
}

async function processInitialPreviewSync(supabase) {
  console.info("[worker] Starting initial full preview sync...");
  let offset = 0;
  const pageSize = 200;
  const folderNames = new Set();
  let skipped = 0;

  while (true) {
    const { data, error } = await supabase
      .from("tasks")
      .select("local_folder_name")
      .not("local_folder_name", "is", null)
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) {
      throw new Error(`Initial preview sync query failed: ${error.message}`);
    }
    const rows = data ?? [];
    if (rows.length === 0) {
      break;
    }

    for (const row of rows) {
      const localFolderName = String(row.local_folder_name ?? "").trim();
      if (!localFolderName) {
        skipped += 1;
        continue;
      }
      const rawDir = path.join(getShootFoldersRoot(), localFolderName, "1_Raw");
      if (!fs.existsSync(rawDir)) {
        skipped += 1;
        continue;
      }
      folderNames.add(localFolderName);
    }

    offset += rows.length;
    if (rows.length < pageSize) {
      break;
    }
  }

  let processed = 0;
  let failed = 0;
  let deferred = 0;
  for (const localFolderName of folderNames) {
    if (isMergePipelineBusy()) {
      deferred += 1;
      continue;
    }
    try {
      await syncPreviewsForLocalFolder(localFolderName);
      processed += 1;
    } catch (error) {
      failed += 1;
      console.error(
        `[worker] Initial preview sync failed for folder ${localFolderName}:`,
        error instanceof Error ? error.message : error
      );
    }
  }

  console.info(
    `[worker] Initial full preview sync finished. folders=${folderNames.size}, processed=${processed}, skipped=${skipped}, deferred=${deferred}, failed=${failed}`
  );
}

function localFolderNameFromRawPath(filePath) {
  const root = getShootFoldersRoot();
  const absolute = path.resolve(filePath);
  const relativeToRoot = path.relative(root, absolute);
  if (!relativeToRoot || relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
    return null;
  }
  const segments = relativeToRoot.split(path.sep).filter(Boolean);
  const rawIndex = segments.indexOf("1_Raw");
  if (rawIndex < 1) {
    return null;
  }
  const taskSegments = segments.slice(0, rawIndex);
  if (taskSegments.length === 0) {
    return null;
  }
  return taskSegments.join(path.sep);
}

function localFolderNameFromSelectsPath(filePath) {
  const root = getShootFoldersRoot();
  const absolute = path.resolve(filePath);
  const relativeToRoot = path.relative(root, absolute);
  if (!relativeToRoot || relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
    return null;
  }
  const segments = relativeToRoot.split(path.sep).filter(Boolean);
  const selectsIndex = segments.indexOf("2_Selects");
  if (selectsIndex < 1) {
    return null;
  }
  const taskSegments = segments.slice(0, selectsIndex);
  if (taskSegments.length === 0) {
    return null;
  }
  return taskSegments.join(path.sep);
}

function getSelectsFolderSnapshot(selectsDir) {
  if (!fs.existsSync(selectsDir)) {
    return "missing";
  }
  try {
    const entries = fs.readdirSync(selectsDir, { withFileTypes: true });
    const snapshot = entries
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const fullPath = path.join(selectsDir, entry.name);
        try {
          const stat = fs.statSync(fullPath);
          return `${entry.name}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
        } catch {
          return `${entry.name}:stat-error`;
        }
      })
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
    return snapshot.join("|");
  } catch (error) {
    return `snapshot-error:${error instanceof Error ? error.message : String(error)}`;
  }
}

async function waitForSelectsFolderToStabilize(localFolderName) {
  const selectsDir = path.join(getShootFoldersRoot(), localFolderName, "2_Selects");
  let previous = "";
  for (let pass = 1; pass <= SELECTS_STABILITY_MAX_PASSES; pass += 1) {
    const current = getSelectsFolderSnapshot(selectsDir);
    if (pass > 1 && current === previous) {
      console.info(
        `[worker] Selects folder stabilized for ${localFolderName} after ${pass} pass(es).`
      );
      return;
    }
    previous = current;
    console.log(
      `[worker] Selects stabilization pass ${pass}/${SELECTS_STABILITY_MAX_PASSES} for ${localFolderName}`
    );
    await sleep(SELECTS_STABILITY_WAIT_MS);
  }
  console.warn(
    `[worker] Selects folder did not stabilize within max passes for ${localFolderName}; proceeding anyway.`
  );
}

function schedulePreviewSync(localFolderName) {
  const existing = previewSyncTimers.get(localFolderName);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    previewSyncTimers.delete(localFolderName);
    void syncPreviewsForLocalFolder(localFolderName).catch((err) => {
      console.error(
        `[worker] Preview sync failed for ${localFolderName}:`,
        err instanceof Error ? err.message : err
      );
    });
  }, PREVIEW_DEBOUNCE_MS);
  previewSyncTimers.set(localFolderName, timer);
}

function requestPreviewRegenSync(localFolderName, reason) {
  if (!localFolderName) {
    return;
  }
  previewSyncAbort.add(localFolderName);
  previewSyncPending.add(localFolderName);
  console.info(`[worker] Queueing preview sync for ${localFolderName} (${reason}).`);
  schedulePreviewSync(localFolderName);
}

function rememberTaskPreviewSignal(taskRow) {
  if (!taskRow || taskRow.id == null) {
    return;
  }
  lastTaskPreviewSignals.set(String(taskRow.id), mergeTaskPreviewSignal(null, taskRow));
}

function hasKnownPreviewSignal(row) {
  return Boolean(
    row &&
      (typeof row.generate_gallery === "boolean" || row.gallery_previews !== undefined)
  );
}

function handleTasksPreviewRealtimeUpdate(payload) {
  const incomingNew = payload?.new && typeof payload.new === "object" ? payload.new : null;
  if (!incomingNew) {
    return;
  }
  const taskId = incomingNew.id != null ? String(incomingNew.id) : "";
  const lastSeen = taskId ? lastTaskPreviewSignals.get(taskId) : null;
  const previousFromPayload = mergeTaskPreviewSignal(lastSeen, payload?.old);
  const previous = hasKnownPreviewSignal(previousFromPayload) ? previousFromPayload : lastSeen;
  const next = mergeTaskPreviewSignal(lastSeen, incomingNew);
  if (taskId) {
    lastTaskPreviewSignals.set(taskId, next);
  }

  const decision = shouldQueuePreviewSyncFromTaskUpdate({ previous, next });
  if (!decision.queue) {
    return;
  }
  requestPreviewRegenSync(decision.localFolderName, decision.reason);
}

async function seedTaskPreviewSignals(supabase) {
  let offset = 0;
  const pageSize = 200;
  while (true) {
    const { data, error } = await supabase
      .from("tasks")
      .select("id, local_folder_name, generate_gallery, gallery_previews")
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) {
      throw new Error(`Failed to seed preview realtime state: ${error.message}`);
    }
    const rows = data ?? [];
    for (const row of rows) {
      rememberTaskPreviewSignal(row);
    }
    if (rows.length < pageSize) {
      break;
    }
    offset += rows.length;
  }
}

function clearTasksPreviewRealtimeReconnectTimer() {
  if (tasksPreviewRealtimeReconnectTimer) {
    clearTimeout(tasksPreviewRealtimeReconnectTimer);
    tasksPreviewRealtimeReconnectTimer = null;
  }
}

async function stopTasksPreviewRealtime() {
  tasksPreviewRealtimeStopped = true;
  clearTasksPreviewRealtimeReconnectTimer();
  const channel = tasksPreviewRealtimeChannel;
  const client = tasksPreviewRealtimeClient;
  tasksPreviewRealtimeChannel = null;
  if (channel && client) {
    try {
      await client.removeChannel(channel);
    } catch (error) {
      console.warn(
        "[worker] Failed to tear down tasks preview realtime channel:",
        error instanceof Error ? error.message : error
      );
    }
  }
}

function scheduleTasksPreviewRealtimeReconnect(reason) {
  if (tasksPreviewRealtimeStopped) {
    return;
  }
  if (tasksPreviewRealtimeReconnectTimer) {
    return;
  }
  tasksPreviewRealtimeAttempt += 1;
  const waitMs = Math.min(30_000, 1000 * 2 ** Math.min(tasksPreviewRealtimeAttempt, 5));
  console.warn(
    `[worker] Tasks preview realtime disconnected (${reason}); reconnecting in ${waitMs}ms.`
  );
  tasksPreviewRealtimeReconnectTimer = setTimeout(() => {
    tasksPreviewRealtimeReconnectTimer = null;
    void startTasksPreviewRealtime().catch((error) => {
      console.error(
        "[worker] Tasks preview realtime reconnect failed:",
        error instanceof Error ? error.message : error
      );
      scheduleTasksPreviewRealtimeReconnect("reconnect-failed");
    });
  }, waitMs);
}

async function startTasksPreviewRealtime() {
  tasksPreviewRealtimeStopped = false;
  clearTasksPreviewRealtimeReconnectTimer();

  if (tasksPreviewRealtimeChannel && tasksPreviewRealtimeClient) {
    try {
      await tasksPreviewRealtimeClient.removeChannel(tasksPreviewRealtimeChannel);
    } catch {
      // Recreate the channel even if teardown of the previous one fails.
    }
    tasksPreviewRealtimeChannel = null;
  }

  if (!tasksPreviewRealtimeClient) {
    tasksPreviewRealtimeClient = getSupabaseClient();
  }

  try {
    await seedTaskPreviewSignals(tasksPreviewRealtimeClient);
  } catch (error) {
    console.warn(
      "[worker] Could not seed tasks preview realtime state:",
      error instanceof Error ? error.message : error
    );
  }

  const channel = tasksPreviewRealtimeClient
    .channel("tasks-preview-regen")
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "tasks" },
      (payload) => {
        try {
          handleTasksPreviewRealtimeUpdate(payload);
        } catch (error) {
          console.warn(
            "[worker] Failed to handle tasks preview realtime update:",
            error instanceof Error ? error.message : error
          );
        }
      }
    )
    .subscribe((status, err) => {
      if (status === "SUBSCRIBED") {
        tasksPreviewRealtimeAttempt = 0;
        console.info("[worker] Subscribed to tasks UPDATE events for gallery preview regeneration.");
        return;
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        const reason = err instanceof Error ? err.message : status;
        scheduleTasksPreviewRealtimeReconnect(reason);
      }
    });

  tasksPreviewRealtimeChannel = channel;
}

function getMergePriorityAt(task) {
  const selection = task?.gallery_selection;
  if (!selection || typeof selection !== "object") {
    return 0;
  }
  const raw = selection.merge_priority_at;
  if (typeof raw !== "string" || !raw.trim()) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** HDR merge/filter pipeline is only for Immobilien (incl. legacy "Real Estate"). */
function requiresMergePipeline(photoshootType) {
  const normalized = String(photoshootType ?? "")
    .trim()
    .toLowerCase();
  return normalized === "immobilien" || normalized === "real estate";
}

function getGallerySelectionObject(gallerySelection) {
  return gallerySelection && typeof gallerySelection === "object" ? gallerySelection : {};
}

function selectionAlreadySynced(gallerySelection) {
  const payload = getGallerySelectionObject(gallerySelection);
  if (payload.merge_bypassed === true) {
    return true;
  }
  return typeof payload.synced_at === "string" && payload.synced_at.trim().length > 0;
}

function sortTasksByMergePriority(tasks) {
  return [...tasks].sort((left, right) => {
    const priorityDelta = getMergePriorityAt(right) - getMergePriorityAt(left);
    if (priorityDelta !== 0) {
      return priorityDelta;
    }
    return String(left.id).localeCompare(String(right.id));
  });
}

function isMergePipelineBusy() {
  return processingPipelineInFlight;
}

async function runProcessingPipeline(supabase, { reason = "poll" } = {}) {
  if (processingPipelineInFlight) {
    console.info(
      `[worker] Skipping processing pipeline (${reason}): active merge in progress for task ${activeMergeTaskId ?? "unknown"} (${activeMergeLocalFolder ?? "unknown folder"}, phase=${activeMergePhase ?? "unknown"}).`
    );
    return false;
  }

  processingPipelineInFlight = true;
  try {
    await processSelectionAvailable(supabase);
    await processPendingProcessing(supabase);
    return true;
  } catch (error) {
    console.error(
      `[worker] Processing pipeline failed (${reason}):`,
      error instanceof Error ? error.message : error
    );
    return false;
  } finally {
    processingPipelineInFlight = false;
    clearActiveMergeContext();
  }
}

async function hasPriorityMergeQueued(supabase) {
  const { data, error } = await supabase
    .from("tasks")
    .select("id, gallery_selection")
    .in("status", [SELECTION_AVAILABLE_STATUS, CLAIM_STATUS, SELECTION_SYNCING_STATUS, ACTIVE_STATUS])
    .limit(50);

  if (error) {
    console.warn(`[worker] Priority merge probe failed: ${error.message}`);
    return false;
  }

  const cutoffMs = Date.now() - 4 * 60 * 60 * 1000;
  return (data ?? []).some((task) => getMergePriorityAt(task) >= cutoffMs);
}

function scheduleSelectsProcessing(localFolderName, filePath, eventName) {
  if (processingPipelineInFlight && activeMergeLocalFolder === localFolderName) {
    console.info(
      `[worker] Ignoring selects watcher event during active merge for ${localFolderName} (task ${activeMergeTaskId ?? "unknown"}).`
    );
    return;
  }

  if ((eventName === "add" || eventName === "change" || eventName === "unlink") && !isSelectsWatcherTriggerFile(filePath)) {
    return;
  }

  if (eventName === "add" || eventName === "change") {
    console.log("New file detected:", filePath);
  }
  console.log(
    `[worker] Selects watcher event="${eventName}" folder="${localFolderName}" path="${filePath}"`
  );
  const existing = selectsProcessTimers.get(localFolderName);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    selectsProcessTimers.delete(localFolderName);
    lastSelectsTriggerAtMs = Date.now();
    void (async () => {
      try {
        if (processingPipelineInFlight) {
          console.info(
            `[worker] Selects debounce elapsed for ${localFolderName}, but merge pipeline is busy; deferring.`
          );
          return;
        }
        console.info(
          `[worker] Selects debounce elapsed for ${localFolderName}. Waiting for stable copy completion before processing.`
        );
        await waitForSelectsFolderToStabilize(localFolderName);
        await runProcessingPipeline(getSupabaseClient(), { reason: `selects-watcher:${localFolderName}` });
      } catch (error) {
        console.error(
          `[worker] Immediate selects-triggered processing failed for ${localFolderName}:`,
          error instanceof Error ? error.message : error
        );
      }
    })();
  }, SELECTS_DEBOUNCE_MS);
  selectsProcessTimers.set(localFolderName, timer);
}

function startWorkerHeartbeat() {
  setInterval(() => {
    const queueSize = selectsProcessTimers.size;
    const lastTrigger = lastSelectsTriggerAtMs
      ? new Date(lastSelectsTriggerAtMs).toISOString()
      : "never";
    const activeMerge = processingPipelineInFlight
      ? `task=${activeMergeTaskId ?? "unknown"} folder=${activeMergeLocalFolder ?? "unknown"} phase=${activeMergePhase ?? "unknown"}`
      : "idle";
    console.info(
      `[Heartbeat] Watcher armed | Debounce queue: ${queueSize} | Last trigger: ${lastTrigger} | Merge pipeline: ${activeMerge}`
    );
  }, 60 * 1000);
}

function startRawFolderWatcher() {
  if (rawWatcherStarted) {
    return;
  }
  rawWatcherStarted = true;

  const root = getShootFoldersRoot();
  const watcher = chokidar.watch(root, {
    ...createShootFolderWatcherOptions(),
    awaitWriteFinish: {
      stabilityThreshold: 2000,
      pollInterval: 100,
    },
  });

  watcher.on("all", (eventName, filePath) => {
    if (!["add", "change", "unlink", "addDir"].includes(eventName)) {
      return;
    }
    if ((eventName === "add" || eventName === "change" || eventName === "unlink") && !isRawWatcherTriggerFile(filePath)) {
      return;
    }
    const localFolderName = localFolderNameFromRawPath(filePath);
    if (!localFolderName) {
      return;
    }
    schedulePreviewSync(localFolderName);
  });

  watcher.on("error", (error) => {
    console.error("[worker] chokidar watcher error:", error);
  });

  console.info(
    `[worker] Watching shoot root for RAW changes: ${root} (polling enabled, awaitWriteFinish=2000/100)`
  );
}

function startSelectsFolderWatcher() {
  if (selectsWatcherStarted) {
    return;
  }
  selectsWatcherStarted = true;

  const root = getShootFoldersRoot();
  const watcher = chokidar.watch(root, createShootFolderWatcherOptions());

  watcher.on("all", (eventName, filePath) => {
    if (!["add", "change", "unlink", "addDir", "unlinkDir"].includes(eventName)) {
      return;
    }
    if ((eventName === "add" || eventName === "change" || eventName === "unlink") && !isSelectsWatcherTriggerFile(filePath)) {
      return;
    }
    const localFolderName = localFolderNameFromSelectsPath(filePath);
    if (!localFolderName) {
      return;
    }
    scheduleSelectsProcessing(localFolderName, filePath, eventName);
  });

  watcher.on("error", (error) => {
    console.error("[worker] selects chokidar watcher error:", error);
  });

  console.info(
    `[worker] Watching shoot root for Selects changes: ${root} (polling enabled, awaitWriteFinish=2500/100, debounce=${SELECTS_DEBOUNCE_MS}ms)`
  );
}

async function syncSelectedRawFilesToSelects(localFolderName, gallerySelection, taskBracketSize) {
  const { selectedChunkIndices, selectedFiles, forceRemerge } = parseSelectionPayload(gallerySelection);
  if (selectedChunkIndices.length === 0 && selectedFiles.length === 0) {
    throw new Error("No selected_chunk_indices in gallery_selection.");
  }

  const base = path.join(getShootFoldersRoot(), localFolderName);
  const rawDir = path.join(base, "1_Raw");
  const selectsDir = path.join(base, "2_Selects");
  fs.mkdirSync(selectsDir, { recursive: true });

  const chunks = await buildTimestampBracketsFromDir(rawDir, {
    taskBracketSize: groupingSizeForCopy(taskBracketSize),
  });
  warnIfBookedBracketMismatch(taskBracketSize, chunks, `1_Raw (${localFolderName})`);
  const rawLookup = buildDirBasenameLookup(rawDir);
  const copiedFiles = [];
  const copiedKeys = new Set();

  const copyResolvedFile = (diskName, reasonLabel) => {
    const sourcePath = path.join(rawDir, diskName);
    const targetPath = path.join(selectsDir, diskName);
    if (!fs.existsSync(sourcePath)) {
      logWorkerSkip(diskName, `selected source missing on disk (${reasonLabel}): ${sourcePath}`);
      return;
    }
    if (fs.existsSync(targetPath) && !forceRemerge) {
      console.log(
        `[worker] 2_Selects already has ${diskName}; keeping existing copy (set force_remerge to overwrite).`
      );
    } else {
      fs.copyFileSync(sourcePath, targetPath);
    }
    const key = lookupBasename(diskName);
    if (!copiedKeys.has(key)) {
      copiedKeys.add(key);
      copiedFiles.push(diskName);
    }
  };

  const copyChunkFiles = (chunk, chunkIndex) => {
    for (const fileName of chunk) {
      const diskName = resolveNameInLookup(rawLookup, fileName);
      if (!diskName) {
        logWorkerSkip(
          fileName,
          `not found in 1_Raw after path/case normalization (chunk ${chunkIndex})`
        );
        continue;
      }
      copyResolvedFile(diskName, `chunk ${chunkIndex}`);
    }
  };

  const selectedFileLookup = new Map();
  for (const wanted of selectedFiles) {
    const diskName = resolveNameInLookup(rawLookup, wanted);
    if (diskName) {
      selectedFileLookup.set(lookupBasename(wanted), diskName);
    }
  }

  for (const chunkIndex of selectedChunkIndices) {
    const chunk = chunks[chunkIndex];
    if (chunk?.length) {
      copyChunkFiles(chunk, chunkIndex);
      continue;
    }
    logWorkerSkip(
      `chunk-${chunkIndex}`,
      `selected chunk index not found in current 1_Raw grouping (${chunks.length} chunk(s))`
    );
  }

  // Copy any payload filenames that were not already included via chunk indices.
  for (const wanted of selectedFiles) {
    const diskName = selectedFileLookup.get(lookupBasename(wanted));
    if (!diskName) {
      logWorkerSkip(wanted, "selected_files entry not found in 1_Raw (path/case mismatch)");
      continue;
    }
    if (copiedKeys.has(lookupBasename(diskName))) {
      continue;
    }
    const matchingChunk = chunks.find((group) =>
      group.some((name) => lookupBasename(name) === lookupBasename(diskName))
    );
    if (matchingChunk) {
      copyChunkFiles(matchingChunk, "selected_files");
    } else {
      copyResolvedFile(diskName, "selected_files");
    }
  }

  if (copiedFiles.length === 0) {
    throw new Error("No selected RAW files were copied to 2_Selects.");
  }
  return { copiedFiles, selectedChunkIndices };
}

async function publishDueSocialPostsLocally() {
  const localOrigin = process.env.LOCAL_APP_ORIGIN?.trim() || "http://127.0.0.1:3000";
  const workerSecret = process.env.LOCAL_WORKER_SECRET?.trim();
  if (!workerSecret) {
    console.warn(
      "[worker] Skipping social publish poll: LOCAL_WORKER_SECRET is not set."
    );
    return;
  }

  const url = `${localOrigin.replace(/\/$/, "")}/api/worker/publish-due-social`;
  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-worker-secret": workerSecret,
        },
        body: "{}",
      },
      60_000
    );
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const message =
        payload?.error ||
        (text.trim() ? text.trim().slice(0, 300) : null) ||
        `HTTP ${response.status}`;
      console.error(`[worker] Social publish poll failed: ${message}`);
      return;
    }
    const processed = Number(payload?.processed) || 0;
    if (processed > 0) {
      console.info(
        `[worker] Social publish poll: processed=${processed} successful=${payload?.successful ?? 0} failed=${payload?.failed ?? 0} skipped=${payload?.skipped ?? 0}`
      );
    }
  } catch (error) {
    console.error(
      "[worker] Social publish poll request failed:",
      toFetchErrorMessage(error, "social publish poll")
    );
  }
}

async function processTaskLocally(task) {
  const localOrigin = process.env.LOCAL_APP_ORIGIN?.trim() || "http://127.0.0.1:3000";
  const workerSecret = requiredEnv("LOCAL_WORKER_SECRET");
  const url = `${localOrigin.replace(/\/$/, "")}/api/worker/process-single-item`;
  const forceRemerge = task.forceRemerge === true;
  console.info(
    `[worker] Calling local process-single-item endpoint: ${url} (timeout ${LOCAL_PROCESS_TIMEOUT_MS_EFFECTIVE}ms, forceRemerge=${forceRemerge})`
  );
  const taskRoot = path.join(getShootFoldersRoot(), String(task.local_folder_name ?? "").trim());
  const selectsDir = path.join(taskRoot, "2_Selects");
  const taskBracketSize = task.bracket_size ?? null;
  const groupingSize = groupingSizeForCopy(taskBracketSize);
  try {
    await backfillSelectsBracketFilesFromRaw(taskRoot, taskBracketSize);
  } catch (error) {
    console.error(
      `[worker] Raw bracket backfill failed for task ${task.id}; merge will use files already in 2_Selects:`,
      error instanceof Error ? error.message : error
    );
  }
  console.info(
    `[worker] Grouping ${selectsDir} into brackets (taskBracketSize=${taskBracketSize ?? "auto"}, groupingSize=${groupingSize ?? "auto"})...`
  );

  let brackets;
  const groupingStartedAtMs = Date.now();
  try {
    brackets = await withHardTimeout(
      buildTimestampBracketsFromDir(selectsDir, { taskBracketSize: groupingSize }),
      BRACKET_GROUPING_TIMEOUT_MS,
      `bracket grouping for ${selectsDir}`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[worker] Bracket grouping failed for task ${task.id} after ${Date.now() - groupingStartedAtMs}ms: ${message}`
    );
    throw new Error(`Bracket grouping failed for task ${task.id}: ${message}`);
  } finally {
    console.info(
      `[worker] Bracket grouping stage finished for task ${task.id} in ${Date.now() - groupingStartedAtMs}ms.`
    );
  }

  warnIfBookedBracketMismatch(taskBracketSize, brackets, `2_Selects (${task.local_folder_name})`);

  const totalItems = brackets.length;
  const processingStartedAtMs = Date.now();

  if (totalItems === 0) {
    throw new Error(`No bracket groups found for task ${task.id} in ${selectsDir}.`);
  }

  let processedItems = 0;
  let failedItems = 0;
  let comfyQueuedCount = 0;
  let comfyFailedCount = 0;
  const comfyErrors = [];
  let expectedComfyJobs = 0;

  for (let photoIndex = 0; photoIndex < totalItems; photoIndex += 1) {
    // Preview "already selected" skips watermarking only. Merge always gets the
    // full bracket that grouping resolved (5 exposures stay 5 files).
    const bracketFiles = chunkSourceFiles(brackets[photoIndex]);
    const firstFileInGroup = bracketFiles[0];
    if (firstFileInGroup) {
      const expectedBaseName = mergedOutputFileName(firstFileInGroup, photoIndex + 1, totalItems);
      const expectedOutFile = path.join(taskRoot, "3_Merged", expectedBaseName);
      if (mergedOutputIsUsable(expectedOutFile) && !forceRemerge) {
        logWorkerSkip(
          expectedBaseName,
          `output already exists in 3_Merged (resume cache). Re-queue merge to overwrite.`
        );
        processedItems += 1;
        continue;
      }
      if (fs.existsSync(expectedOutFile) && forceRemerge) {
        console.log(
          `[worker] forceRemerge: overwriting existing 3_Merged output ${expectedBaseName}`
        );
      }
    }

    console.log(
      `[Worker] Task ${task.id}: Merging photo ${photoIndex + 1} of ${totalItems} with ${bracketFiles.length} file(s):`,
      bracketFiles
    );
    if (bracketFiles.length === 0) {
      failedItems += 1;
      console.error(
        `[worker] Bracket ${photoIndex + 1} has no raw files to merge (preview skip must not drop the file list).`
      );
      continue;
    }
    try {
      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-worker-secret": workerSecret,
          },
          body: JSON.stringify({
            taskId: String(task.id),
            local_folder_name: task.local_folder_name,
            bracketIndex: photoIndex,
            bracket_size: groupingSize,
            totalBrackets: totalItems,
            files: bracketFiles,
            forceRemerge,
          }),
        },
        LOCAL_PROCESS_TIMEOUT_MS_EFFECTIVE
      );
      const responseText = await response.text();
      let payload = null;
      try {
        payload = responseText ? JSON.parse(responseText) : null;
      } catch {
        payload = null;
      }
      if (!response.ok || !payload?.success) {
        const message =
          payload?.error ||
          (responseText.trim() && !responseText.trim().startsWith("<")
            ? responseText.trim().slice(0, 500)
            : null) ||
          `Local single-item processing failed for task ${task.id} bracket ${photoIndex} (HTTP ${response.status}).`;
        throw new Error(message);
      }

      // Trust the API only after verifying the merged JPEG actually landed on disk.
      if (firstFileInGroup) {
        const expectedBaseName = mergedOutputFileName(firstFileInGroup, photoIndex + 1, totalItems);
        const expectedOutFile = path.join(taskRoot, "3_Merged", expectedBaseName);
        if (!fs.existsSync(expectedOutFile)) {
          throw new Error(
            `Merged output missing after reported success for bracket ${photoIndex + 1}: ${expectedBaseName}`
          );
        }
      }

      processedItems += 1;
      comfyQueuedCount += Number(payload?.comfyQueuedCount) || 0;
      comfyFailedCount += Number(payload?.comfyFailedCount) || 0;
      expectedComfyJobs += Number(payload?.expectedComfyJobs) || 0;
      if (Array.isArray(payload?.comfyErrors)) {
        for (const errorLine of payload.comfyErrors) {
          comfyErrors.push(String(errorLine));
        }
      }
    } catch (err) {
      failedItems += 1;
      const message = toFetchErrorMessage(
        err,
        `[worker] process-single-item request failed for task ${task.id} bracket ${photoIndex}`
      );
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      console.error("Merge CLI Error:", message);
      console.error(message, cause ?? err);
      // Continue with next bracket/photo set even when this one fails.
      continue;
    }
  }

  const mergedVerification = verifyMergedOutputsExist(taskRoot, brackets);

  return {
    totalItems,
    processedItems,
    failedItems,
    processingStartedAtMs,
    expectedComfyJobs,
    comfyQueuedCount,
    comfyFailedCount,
    comfyErrors,
    mergedVerification,
  };
}

async function finalizeTask(supabase, taskId, status, extras = {}) {
  // Read the current task so we can accumulate any in-progress editing timer.
  const { data: currentTask } = await supabase
    .from("tasks")
    .select("status, editing_started_at, total_editing_seconds")
    .eq("id", taskId)
    .maybeSingle();

  const updatePayload = { status, ...extras };

  const stop = applyEditingTimerStopIfNeeded(updatePayload, currentTask, status);
  if (stop) {
    console.info(
      `[worker] Accumulating editing timer for task ${taskId}: elapsed=${stop.elapsedSeconds}s, new total=${updatePayload.total_editing_seconds}s.`
    );
  }

  if (status === READY_FOR_REVIEW_STATUS && updatePayload.processing_error === undefined) {
    updatePayload.processing_error = null;
  }

  const { error } = await supabase.from("tasks").update(updatePayload).eq("id", taskId);
  if (error) {
    throw new Error(`Failed to set status ${status} for task ${taskId}: ${error.message}`);
  }
}

function guessStorageContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".bmp":
      return "image/bmp";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".avi":
      return "video/x-msvideo";
    case ".mkv":
      return "video/x-matroska";
    case ".webm":
      return "video/webm";
    case ".pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

async function uploadFileToBucket(supabase, bucket, storagePath, filePath) {
  const buffer = await fs.promises.readFile(filePath);
  const { error } = await supabase.storage.from(bucket).upload(storagePath, buffer, {
    upsert: true,
    contentType: guessStorageContentType(filePath),
    cacheControl: "3600",
  });
  if (error) {
    throw new Error(error.message);
  }
}

async function waitForComfyOutputs(taskRoot, expectedSqiCount, startedAtMs, timeoutMs = COMFY_WAIT_TIMEOUT_MS) {
  if (expectedSqiCount <= 0) {
    return { copied: 0, timedOut: false };
  }
  const finalDir = path.join(taskRoot, "4_Final");
  fs.mkdirSync(finalDir, { recursive: true });
  const comfyOutputDir = path.resolve(COMFY_OUTPUT_DIR);
  if (!fs.existsSync(comfyOutputDir)) {
    console.warn(`[worker] ComfyUI output dir not found: ${comfyOutputDir}. Skipping wait.`);
    return { copied: 0, timedOut: true };
  }

  const copiedSourcePaths = new Set();
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const entries = await fs.promises.readdir(comfyOutputDir, { withFileTypes: true }).catch(() => []);
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isImageFile(entry.name)) {
        continue;
      }
      const sourcePath = path.join(comfyOutputDir, entry.name);
      const stat = await fs.promises.stat(sourcePath).catch(() => null);
      if (!stat || stat.mtimeMs + 1000 < startedAtMs) {
        continue;
      }
      candidates.push({ sourcePath, name: entry.name, mtimeMs: stat.mtimeMs });
    }
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);

    for (const candidate of candidates) {
      if (copiedSourcePaths.has(candidate.sourcePath)) {
        continue;
      }
      const parsed = path.parse(candidate.name);
      const targetName = `AI_${parsed.name}${parsed.ext || ".jpg"}`;
      let targetPath = path.join(finalDir, targetName);
      let suffix = 1;
      while (fs.existsSync(targetPath)) {
        targetPath = path.join(finalDir, `${path.parse(targetName).name}_${suffix}${path.extname(targetName)}`);
        suffix += 1;
      }
      try {
        await fs.promises.copyFile(candidate.sourcePath, targetPath);
        copiedSourcePaths.add(candidate.sourcePath);
        console.info(`[worker] Copied Comfy output: ${candidate.sourcePath} -> ${targetPath}`);
      } catch (err) {
        console.error("RAW COMFY ERROR:", err);
        console.error(
          `[worker] Failed to copy Comfy output: ${candidate.sourcePath} -> ${targetPath}`,
          err instanceof Error ? err.message : err
        );
      }
    }

    if (copiedSourcePaths.size >= expectedSqiCount) {
      return { copied: copiedSourcePaths.size, timedOut: false };
    }
    await sleep(1500);
  }

  console.warn(
    `[worker] ComfyUI wait timed out. expected=${expectedSqiCount}, copied=${copiedSourcePaths.size}, output_dir=${comfyOutputDir}`
  );
  return { copied: copiedSourcePaths.size, timedOut: true };
}

async function uploadMergedAndFinalsForReview(supabase, localFolderName) {
  const taskRoot = path.join(getShootFoldersRoot(), localFolderName);
  const mergedDir = path.join(taskRoot, "3_Merged");
  const finalDir = path.join(taskRoot, "4_Final");
  // Include images plus Edited-stage deliverables (video/PDF) for 4_Final sync.
  const finalDeliverableMatcher = /\.(jpe?g|png|tiff?|webp|bmp|gif|mp4|mov|avi|mkv|webm|pdf)$/i;

  console.info(`[worker] Finals upload scan: mergedDir=${mergedDir}, finalDir=${finalDir}`);
  const mergedFiles = readNaturallySortedImageFiles(mergedDir);
  let mergedUploaded = 0;
  for (const fileName of mergedFiles) {
    const localPath = path.join(mergedDir, fileName);
    const storagePath = sanitizeStoragePath(`${localFolderName}/3_Merged/${fileName}`);
    await withRetry(`upload merged ${storagePath}`, async () =>
      uploadFileToBucket(supabase, SUPABASE_FINALS_BUCKET, storagePath, localPath)
    );
    mergedUploaded += 1;
  }

  const finalEntries = fs.existsSync(finalDir) ? await fs.promises.readdir(finalDir, { withFileTypes: true }) : [];
  const finalFiles = finalEntries
    .filter((entry) => entry.isFile() && finalDeliverableMatcher.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
  let finalUploaded = 0;
  for (const fileName of finalFiles) {
    const localPath = path.join(finalDir, fileName);
    const storagePath = sanitizeStoragePath(`${localFolderName}/4_Final/${fileName}`);
    await withRetry(`upload final ${storagePath}`, async () =>
      uploadFileToBucket(supabase, SUPABASE_FINALS_BUCKET, storagePath, localPath)
    );
    finalUploaded += 1;
  }
  console.info(
    `[worker] Finals upload complete for ${localFolderName}: merged_uploaded=${mergedUploaded}/${mergedFiles.length}, final_uploaded=${finalUploaded}/${finalFiles.length}, bucket=${SUPABASE_FINALS_BUCKET}`
  );
}

/**
 * Creates `1_Raw` … `4_Final` under D:\Photos_2026 (effective root), then sets status to Booking.
 */
async function processAwaitingFolderCreation(supabase) {
  const { data, error } = await supabase
    .from("tasks")
    .select("id, title, company_name, photoshoot_type, street, city, shoot_location, photoshoot_date")
    .eq("status", AWAITING_FOLDER_STATUS)
    .order("id", { ascending: true })
    .limit(20);

  if (error) {
    throw new Error(`Folder queue poll failed: ${error.message}`);
  }

  const queue = data ?? [];
  if (queue.length === 0) {
    return;
  }

  console.info(`[worker] Found ${queue.length} task(s) awaiting local folder creation.`);
  const root = getShootFoldersRoot();

  try {
    fs.mkdirSync(root, { recursive: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[worker] FOLDER_CREATE_ERROR|root|Cannot create/access shoot root "${root}": ${message}`);
    throw new Error(`Cannot create/access shoot root "${root}": ${message}`);
  }

  for (const row of queue) {
    const taskId = String(row.id);
    try {
      const folderName = buildLocalFolderNameFromTask(row);
      const base = path.join(root, folderName);

      for (const sub of ["1_Raw", "2_Selects", "3_Merged", "4_Final"]) {
        try {
          fs.mkdirSync(path.join(base, sub), { recursive: true });
        } catch (mkdirErr) {
          const message = mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr);
          throw new Error(`mkdir failed for "${path.join(base, sub)}": ${message}`);
        }
      }

      const { error: updateError } = await supabase
        .from("tasks")
        .update({ local_folder_name: folderName, status: BOOKING_STATUS })
        .eq("id", taskId)
        .eq("status", AWAITING_FOLDER_STATUS);

      if (updateError) {
        console.error(`[worker] Could not save folder name for task ${taskId}:`, updateError.message);
        continue;
      }

      console.info(`[worker] Created shoot folders for task ${taskId} under ${base}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Marker consumed by electron/main.js (packaged builds show dialog.showErrorBox).
      console.error(`[worker] FOLDER_CREATE_ERROR|${taskId}|${message}`);
      console.error(`[worker] Folder creation failed for task ${taskId}:`, message);
    }
  }
}

async function processPendingProcessing(supabase) {
  const { data, error } = await supabase
    .from("tasks")
    .select("id, local_folder_name, status, gallery_selection, bracket_size")
    .eq("status", CLAIM_STATUS)
    .order("id", { ascending: true })
    .limit(20);

  if (error) {
    throw new Error(`Polling failed: ${error.message}`);
  }

  const queue = sortTasksByMergePriority(data ?? []);
  if (queue.length === 0) {
    console.info(`[worker] No ${CLAIM_STATUS} tasks found.`);
    return;
  }

  console.info(`[worker] Found ${queue.length} queued task(s).`);
  for (const [index, task] of queue.entries()) {
    console.log(`[Worker] Processing item ${index + 1} of ${queue.length}...`);
    const taskId = String(task.id);
    const localFolderName = String(task.local_folder_name ?? "").trim();
    if (!localFolderName) {
      console.warn(`[worker] Skipping task ${taskId}: missing local_folder_name.`);
      continue;
    }

    try {
      const claimed = await claimTask(supabase, taskId);
      if (!claimed) {
        console.info(`[worker] Task ${taskId} already claimed by another worker.`);
        continue;
      }

      console.info(`[worker] Processing task ${taskId}...`);
      setActiveMergeContext(taskId, localFolderName, "merge");
      const processingResult = await processTaskLocally({
        id: taskId,
        local_folder_name: localFolderName,
        bracket_size: task.bracket_size ?? null,
        forceRemerge: parseSelectionPayload(task.gallery_selection).forceRemerge,
      });
      console.info(
        `[worker] Local Comfy trigger summary for task ${taskId}: queued=${processingResult.comfyQueuedCount}, failed=${processingResult.comfyFailedCount}, processed=${processingResult.processedItems}/${processingResult.totalItems}, failedItems=${processingResult.failedItems}`
      );
      if (processingResult.comfyErrors.length > 0) {
        for (const errorLine of processingResult.comfyErrors) {
          console.error(`[worker] ${errorLine}`);
        }
      }

      const mergedVerification = processingResult.mergedVerification ?? {
        ok: false,
        missing: ["verification-unavailable"],
        expectedCount: processingResult.totalItems,
        presentCount: 0,
      };

      if (processingResult.failedItems > 0 || processingResult.processedItems !== processingResult.totalItems) {
        const failReason = truncateProcessingError(
          `Merge failed: ${processingResult.failedItems} of ${processingResult.totalItems} bracket(s) failed` +
            (mergedVerification.missing?.length
              ? `; missing in 3_Merged/: ${mergedVerification.missing.join(", ")}`
              : ".")
        );
        console.error(`[worker] Task ${taskId} hard-fail -> ${SELECTION_FAILED_STATUS}: ${failReason}`);
        await finalizeTask(supabase, taskId, SELECTION_FAILED_STATUS, {
          processing_error: failReason,
        });
        continue;
      }

      if (!mergedVerification.ok) {
        const failReason = truncateProcessingError(
          `Merge incomplete: expected ${mergedVerification.expectedCount} file(s) in 3_Merged/, ` +
            `found ${mergedVerification.presentCount}. Missing: ${(mergedVerification.missing || []).join(", ") || "unknown"}`
        );
        console.error(`[worker] Task ${taskId} hard-fail -> ${SELECTION_FAILED_STATUS}: ${failReason}`);
        await finalizeTask(supabase, taskId, SELECTION_FAILED_STATUS, {
          processing_error: failReason,
        });
        continue;
      }

      const taskRoot = path.join(getShootFoldersRoot(), localFolderName);
      const expectedComfyJobs = Number(processingResult.expectedComfyJobs ?? 0);
      const queuedComfyJobs = Number(processingResult.comfyQueuedCount ?? 0);
      const failedComfyJobs = Number(processingResult.comfyFailedCount ?? 0);
      const noMergeNeeded = expectedComfyJobs === 0;
      let comfyResult = { copied: 0, timedOut: false };

      if (processingResult.comfyQueuedCount > 0 && expectedComfyJobs > 0) {
        comfyResult = await waitForComfyOutputs(
          taskRoot,
          expectedComfyJobs,
          Number(processingResult.processingStartedAtMs ?? Date.now())
        );
        if (comfyResult.timedOut) {
          console.warn(`[worker] Continuing task ${taskId} after Comfy timeout.`);
        }
      } else {
        console.warn(
          `[worker] Skipping Comfy wait for task ${taskId} (queued=${processingResult.comfyQueuedCount}, failed=${processingResult.comfyFailedCount}, expected=${expectedComfyJobs}).`
        );
      }

      // `noMergeNeeded` covers two cases:
      //   (a) all brackets were skipped because they were already merged on a
      //       previous (interrupted) run — resume path.
      //   (b) the task genuinely has no _sqi files so no Comfy jobs are needed.
      // In both cases every bracket was processed without failure, so we can
      // upload the existing merged/final files and advance to Ready for Review.
      const fullyMerged =
        processingResult.failedItems === 0 &&
        processingResult.processedItems === processingResult.totalItems &&
        mergedVerification.ok &&
        (
          noMergeNeeded ||
          (
            queuedComfyJobs === expectedComfyJobs &&
            failedComfyJobs === 0 &&
            comfyResult.timedOut === false &&
            Number(comfyResult.copied ?? 0) >= expectedComfyJobs
          )
        );

      if (fullyMerged) {
        // Final gate: re-check disk before promoting to Ready for Review.
        const finalCheck = verifyMergedOutputsExist(
          taskRoot,
          await buildTimestampBracketsFromDir(path.join(taskRoot, "2_Selects"), {
            taskBracketSize: groupingSizeForCopy(task.bracket_size ?? null),
          })
        );
        if (!finalCheck.ok) {
          const failReason = truncateProcessingError(
            `Pre-review FS check failed: missing in 3_Merged/: ${(finalCheck.missing || []).join(", ") || "unknown"}`
          );
          console.error(`[worker] Task ${taskId} hard-fail -> ${SELECTION_FAILED_STATUS}: ${failReason}`);
          await finalizeTask(supabase, taskId, SELECTION_FAILED_STATUS, {
            processing_error: failReason,
          });
          continue;
        }

        await uploadMergedAndFinalsForReview(supabase, localFolderName);
        await finalizeTask(supabase, taskId, READY_FOR_REVIEW_STATUS);
        console.info(`[worker] Task ${taskId} marked as ${READY_FOR_REVIEW_STATUS}.`);
      } else {
        const reasonParts = [
          noMergeNeeded ? "no-merge-needed" : null,
          queuedComfyJobs !== expectedComfyJobs
            ? `queued-mismatch(${queuedComfyJobs}/${expectedComfyJobs})`
            : null,
          failedComfyJobs > 0 ? `failed=${failedComfyJobs}` : null,
          comfyResult.timedOut ? "timeout" : null,
          expectedComfyJobs > 0 && Number(comfyResult.copied ?? 0) < expectedComfyJobs
            ? `copied-mismatch(${Number(comfyResult.copied ?? 0)}/${expectedComfyJobs})`
            : null,
        ].filter(Boolean);
        const failReason = truncateProcessingError(
          `Merge pipeline incomplete (${reasonParts.join(", ") || "unknown-reason"}).`
        );
        console.error(`[worker] Task ${taskId} hard-fail -> ${SELECTION_FAILED_STATUS}: ${failReason}`);
        await finalizeTask(supabase, taskId, SELECTION_FAILED_STATUS, {
          processing_error: failReason,
        });
      }
    } catch (err) {
      console.error("RAW COMFY ERROR:", err);
      console.error(`[worker] Task ${taskId} failed:`, err instanceof Error ? err.message : err);
      try {
        const failReason = truncateProcessingError(
          err instanceof Error ? err.message : String(err ?? "Merge worker crashed.")
        );
        await finalizeTask(supabase, taskId, SELECTION_FAILED_STATUS, {
          processing_error: failReason,
        });
      } catch (statusErr) {
        console.error(
          `[worker] Could not set fallback status for ${taskId}:`,
          statusErr instanceof Error ? statusErr.message : statusErr
        );
      }
      // Continue processing the remaining queue items even when one item fails.
      continue;
    } finally {
      if (activeMergeTaskId === taskId) {
        clearActiveMergeContext();
      }
    }
  }
}

async function recoverOrphanedWorkerTasksOnStartup(supabase) {
  const { data: processingTasks, error: processingError } = await supabase
    .from("tasks")
    .select("id, local_folder_name, editing_started_at, total_editing_seconds")
    .eq("status", ACTIVE_STATUS)
    .order("id", { ascending: true })
    .limit(50);

  if (processingError) {
    console.warn(`[worker] Orphaned ${ACTIVE_STATUS} recovery query failed: ${processingError.message}`);
  } else {
    for (const task of processingTasks ?? []) {
      const taskId = String(task.id);
      const localFolderName = String(task.local_folder_name ?? "").trim();

      // Accumulate any in-progress editing timer before moving back to pending.
      const startedAt = typeof task.editing_started_at === "string" ? task.editing_started_at : null;
      const startedAtMs = startedAt ? Date.parse(startedAt) : NaN;
      const elapsed = Number.isFinite(startedAtMs)
        ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
        : 0;
      const prevTotal = Number(task.total_editing_seconds ?? 0);

      const recoveryPayload = {
        status: CLAIM_STATUS,
        editing_started_at: null,
        total_editing_seconds: prevTotal + elapsed,
      };

      const { error } = await supabase.from("tasks").update(recoveryPayload).eq("id", taskId);
      if (error) {
        console.error(`[worker] Could not recover orphaned ${ACTIVE_STATUS} task ${taskId}:`, error.message);
        continue;
      }
      console.warn(
        `[worker] Recovered orphaned ${ACTIVE_STATUS} task ${taskId}${localFolderName ? ` (${localFolderName})` : ""} -> ${CLAIM_STATUS}. Accumulated ${elapsed}s editing time (new total: ${recoveryPayload.total_editing_seconds}s).`
      );
    }
  }

  const { data: syncingTasks, error: syncingError } = await supabase
    .from("tasks")
    .select("id, local_folder_name, gallery_selection")
    .eq("status", SELECTION_SYNCING_STATUS)
    .order("id", { ascending: true })
    .limit(50);

  if (syncingError) {
    console.warn(`[worker] Orphaned ${SELECTION_SYNCING_STATUS} recovery query failed: ${syncingError.message}`);
  } else {
    for (const task of syncingTasks ?? []) {
      const taskId = String(task.id);
      const localFolderName = String(task.local_folder_name ?? "").trim();
      const { selectedChunkIndices } = parseSelectionPayload(task.gallery_selection);
      if (selectedChunkIndices.length === 0) {
        continue;
      }
      try {
        await finalizeTask(supabase, taskId, SELECTION_AVAILABLE_STATUS);
      } catch (error) {
        console.error(
          `[worker] Could not recover orphaned ${SELECTION_SYNCING_STATUS} task ${taskId}:`,
          error instanceof Error ? error.message : error
        );
        continue;
      }
      console.warn(
        `[worker] Recovered orphaned ${SELECTION_SYNCING_STATUS} task ${taskId}${localFolderName ? ` (${localFolderName})` : ""} -> ${SELECTION_AVAILABLE_STATUS}.`
      );
    }
  }
}

async function recoverStaleSelectionSyncTasks(supabase) {
  const { data, error } = await supabase
    .from("tasks")
    .select("id, gallery_selection")
    .eq("status", SELECTION_SYNCING_STATUS)
    .order("id", { ascending: true })
    .limit(20);

  if (error) {
    console.warn(`[worker] Stale selection-sync recovery query failed: ${error.message}`);
    return;
  }

  for (const task of data ?? []) {
    const taskId = String(task.id);
    const { selectedChunkIndices } = parseSelectionPayload(task.gallery_selection);
    if (selectedChunkIndices.length > 0) {
      continue;
    }

    console.warn(
      `[worker] Recovering task ${taskId} stuck in ${SELECTION_SYNCING_STATUS} with invalid gallery_selection.`
    );
    try {
      await resolveSelectionSyncFailure(
        supabase,
        taskId,
        new Error("No selected_chunk_indices in gallery_selection.")
      );
    } catch (statusErr) {
      console.error(
        `[worker] Could not recover stale selection sync for ${taskId}:`,
        statusErr instanceof Error ? statusErr.message : statusErr
      );
    }
  }
}

async function processSelectionAvailable(supabase) {
  await recoverStaleSelectionSyncTasks(supabase);

  const { data, error } = await supabase
    .from("tasks")
    .select("id, local_folder_name, gallery_selection, status, photoshoot_type, bracket_size")
    .eq("status", SELECTION_AVAILABLE_STATUS)
    .order("id", { ascending: true })
    .limit(20);

  if (error) {
    throw new Error(`Selection sync poll failed: ${error.message}`);
  }

  const queue = sortTasksByMergePriority(data ?? []);
  if (queue.length === 0) {
    console.info(`[worker] No ${SELECTION_AVAILABLE_STATUS} tasks found.`);
    return;
  }

  console.info(`[worker] Found ${queue.length} task(s) waiting for selection sync.`);
  for (const task of queue) {
    const taskId = String(task.id);
    const localFolderName = String(task.local_folder_name ?? "").trim();
    if (!localFolderName) {
      console.warn(`[worker] Skipping task ${taskId}: missing local_folder_name.`);
      continue;
    }

    const needsMerge = requiresMergePipeline(task.photoshoot_type);
    // Non-Immobilien tasks stay on Selection Available after copy; skip once synced.
    if (!needsMerge && selectionAlreadySynced(task.gallery_selection)) {
      continue;
    }

    const claimed = await claimTaskForStatus(
      supabase,
      taskId,
      SELECTION_AVAILABLE_STATUS,
      SELECTION_SYNCING_STATUS
    );
    if (!claimed) {
      console.info(`[worker] Task ${taskId} selection sync already claimed by another worker.`);
      continue;
    }

    setActiveMergeContext(taskId, localFolderName, "selection-sync");

    try {
      const syncResult = await syncSelectedRawFilesToSelects(
        localFolderName,
        task.gallery_selection,
        task.bracket_size ?? null
      );
      const nextGallerySelection = {
        ...getGallerySelectionObject(task.gallery_selection),
        synced_at: new Date().toISOString(),
        synced_selected_files: syncResult.copiedFiles,
      };

      if (needsMerge) {
        await withRetry(`set pending_processing after selection sync for task ${taskId}`, async () => {
          const { error: updateError } = await supabase
            .from("tasks")
            .update({
              status: CLAIM_STATUS,
              gallery_selection: nextGallerySelection,
            })
            .eq("id", taskId);
          if (updateError) {
            throw new Error(updateError.message);
          }
        });
        console.info(
          `[worker] Synced ${syncResult.copiedFiles.length} selected RAW file(s) into 2_Selects for task ${taskId}; queued merge (${task.photoshoot_type || "Immobilien"}).`
        );
      } else {
        nextGallerySelection.merge_bypassed = true;
        nextGallerySelection.merge_bypassed_reason = "non_immobilien_photoshoot_type";
        await withRetry(
          `restore Selection Available after selection copy (merge bypassed) for task ${taskId}`,
          async () => {
            const { error: updateError } = await supabase
              .from("tasks")
              .update({
                status: SELECTION_AVAILABLE_STATUS,
                gallery_selection: nextGallerySelection,
              })
              .eq("id", taskId);
            if (updateError) {
              throw new Error(updateError.message);
            }
          }
        );
        console.info(
          `[worker] Copied ${syncResult.copiedFiles.length} selected file(s) into 2_Selects for task ${taskId}; merge bypassed for photoshoot_type="${task.photoshoot_type || ""}". Status left as ${SELECTION_AVAILABLE_STATUS}.`
        );
      }
    } catch (err) {
      console.error(`[worker] Selection sync failed for task ${taskId}:`, err instanceof Error ? err.message : err);
      try {
        await resolveSelectionSyncFailure(supabase, taskId, err);
      } catch (statusErr) {
        console.error(
          `[worker] Could not update task status after selection sync failure for ${taskId}:`,
          statusErr instanceof Error ? statusErr.message : statusErr
        );
      }
    } finally {
      if (activeMergeTaskId === taskId) {
        clearActiveMergeContext();
      }
    }
  }
}

async function main() {
  console.info("[worker] Starting processing worker...");
  console.info(`[worker] cwd=${process.cwd()} scriptDir=${__dirname}`);
  console.info(
    `[worker] packaged=${process.env.PHOTOSHOOT_IS_PACKAGED === "1" ? "yes" : "no"} BASE_DIR=${process.env.BASE_DIR ?? "(unset)"} PHOTOS_ROOT=${process.env.PHOTOS_ROOT ?? "(unset)"}`
  );
  console.info(`[worker] Shoot folders root: ${getShootFoldersRoot()}`);
  console.info(
    `[worker] Retry config: attempts=${RETRY_ATTEMPTS}, base_ms=${RETRY_BASE_MS}, processing_poll_ms=${PROCESSING_POLL_INTERVAL_MS}`
  );
  console.info(
    `[worker] Retry env raw values: WORKER_RETRY_ATTEMPTS=${process.env.WORKER_RETRY_ATTEMPTS ?? "(unset)"}, WORKER_RETRY_BASE_MS=${process.env.WORKER_RETRY_BASE_MS ?? "(unset)"}`
  );
  console.info(
    `[worker] Preview retry config: attempts=${PREVIEW_RETRY_ATTEMPTS}, base_ms=${PREVIEW_RETRY_BASE_MS}, grouping=timestamp-dynamic, bucket=${SUPABASE_PREVIEWS_BUCKET}`
  );
  console.info(
    `[worker] Preview env raw values: PREVIEW_RETRY_ATTEMPTS=${process.env.PREVIEW_RETRY_ATTEMPTS ?? "(unset)"}, PREVIEW_RETRY_BASE_MS=${process.env.PREVIEW_RETRY_BASE_MS ?? "(unset)"}, SUPABASE_PREVIEWS_BUCKET=${process.env.SUPABASE_PREVIEWS_BUCKET ?? "(unset)"}`
  );
  console.info(
    `[worker] Comfy output dir: ${COMFY_OUTPUT_DIR}; wait_timeout_ms=${COMFY_WAIT_TIMEOUT_MS}; SUPABASE_FINALS_BUCKET=${SUPABASE_FINALS_BUCKET}`
  );
  console.info(
    `[worker] Merge timeouts: single_item_ms=${LOCAL_PROCESS_TIMEOUT_MS_EFFECTIVE}, priority_poll_ms=${PRIORITY_POLL_INTERVAL_MS}`
  );
  await logExiftoolStartupStatus();
  console.info("[worker] Starting initial preview sync in background (does not block merge pipeline).");
  void processInitialPreviewSync(getSupabaseClient()).catch((err) => {
    console.error("[worker] Initial full preview sync failed:", err instanceof Error ? err.message : err);
  });
  startRawFolderWatcher();
  startSelectsFolderWatcher();
  startWorkerHeartbeat();
  void startTasksPreviewRealtime().catch((err) => {
    console.error(
      "[worker] Tasks preview realtime subscribe failed:",
      err instanceof Error ? err.message : err
    );
    scheduleTasksPreviewRealtimeReconnect("startup-failed");
  });

  await processAwaitingFolderCreation(getSupabaseClient()).catch((err) => {
    console.error("[worker] Initial folder run failed:", err instanceof Error ? err.message : err);
  });

  setInterval(() => {
    void processAwaitingFolderCreation(getSupabaseClient()).catch((err) => {
      console.error("[worker] Folder poll failed:", err instanceof Error ? err.message : err);
    });
  }, FOLDER_POLL_INTERVAL_MS);

  const supabase = getSupabaseClient();
  await recoverOrphanedWorkerTasksOnStartup(supabase).catch((err) => {
    console.error(
      "[worker] Orphaned worker task recovery failed:",
      err instanceof Error ? err.message : err
    );
  });

  await runProcessingPipeline(supabase, { reason: "startup" }).catch((err) => {
    console.error("[worker] Initial processing run failed:", err instanceof Error ? err.message : err);
  });

  setInterval(() => {
    void runProcessingPipeline(getSupabaseClient(), { reason: "scheduled-poll" }).catch((err) => {
      console.error("[worker] Processing poll failed:", err instanceof Error ? err.message : err);
    });
  }, PROCESSING_POLL_INTERVAL_MS);

  setInterval(() => {
    void (async () => {
      if (isMergePipelineBusy()) {
        return;
      }
      const supabase = getSupabaseClient();
      if (!(await hasPriorityMergeQueued(supabase))) {
        return;
      }
      await runProcessingPipeline(supabase, { reason: "priority-poll" });
    })().catch((err) => {
      console.error("[worker] Priority poll failed:", err instanceof Error ? err.message : err);
    });
  }, PRIORITY_POLL_INTERVAL_MS);

  setInterval(() => {
    void processInitialPreviewSync(getSupabaseClient()).catch((err) => {
      console.error("[worker] Preview fallback sync failed:", err instanceof Error ? err.message : err);
    });
  }, PREVIEW_FALLBACK_SYNC_INTERVAL_MS);

  console.info(
    `[worker] Social publish poll enabled every ${SOCIAL_PUBLISH_POLL_INTERVAL_MS}ms via /api/worker/publish-due-social`
  );
  await publishDueSocialPostsLocally().catch((err) => {
    console.error(
      "[worker] Initial social publish poll failed:",
      err instanceof Error ? err.message : err
    );
  });
  setInterval(() => {
    void publishDueSocialPostsLocally().catch((err) => {
      console.error(
        "[worker] Social publish poll failed:",
        err instanceof Error ? err.message : err
      );
    });
  }, SOCIAL_PUBLISH_POLL_INTERVAL_MS);
}

function shutdownWorker(signal) {
  console.info(`[worker] Received ${signal}; closing preview realtime channel.`);
  void stopTasksPreviewRealtime().finally(() => {
    process.exit(0);
  });
}

process.on("SIGINT", () => {
  shutdownWorker("SIGINT");
});
process.on("SIGTERM", () => {
  shutdownWorker("SIGTERM");
});

process.on("unhandledRejection", (reason) => {
  console.error(
    "[worker] Unhandled promise rejection (worker continues):",
    reason instanceof Error ? reason.message : reason
  );
});

process.on("uncaughtException", (error) => {
  console.error("[worker] Uncaught exception (worker continues):", error);
});

void main();
