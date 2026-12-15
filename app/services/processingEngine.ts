import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { PHOTOS_ROOT } from "@/lib/photosPaths";
import { resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { fetchWithTimeout } from "@/lib/server/fetchWithTimeout";
import {
  assertCliExecutableExists,
  CliProcessError,
  spawnCliWithDiagnostics,
} from "@/lib/server/spawnCli";

const execAsync = promisify(exec);

const SNS_HDR_PATH = process.env.SNSHDR_PATH?.trim() || "C:\\Program Files\\SNS-HDR Pro 2\\SNS-HDR.exe";
const SNS_HDR_PRESET = process.env.SNSHDR_PRESET?.trim() || "Hero_Interior";
const SNS_HDR_PRESET_PATH = process.env.SNSHDR_PRESET_PATH?.trim() || "";
const RAW_THERAPEE_CLI_PATH = process.env.RAW_THERAPEE_CLI_PATH?.trim() || "";
const LENS_CORRECTION_PP3_PATH = path.join(process.cwd(), "lens-correction.pp3");
const EXIFTOOL_PATH =
  process.env.EXIFTOOL_PATH?.trim() || "C:\\Program Files\\SNS-HDR Pro 2\\ExifTool.exe";
const COMFY_TRIGGER_TOKENS = (process.env.COMFYUI_TRIGGER_TOKENS ?? "_sqi")
  .split(",")
  .map((token) => token.trim().toLowerCase())
  .filter(Boolean);
const COMFY_PROMPT_URL = `${resolveComfyBaseUrl()}/prompt`;

const IMAGE_EXT = new Set([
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
]);

const RAW_EXT = new Set([
  ".nef",
  ".arw",
  ".cr2",
  ".cr3",
  ".dng",
  ".raf",
  ".rw2",
  ".orf",
]);

export type ProcessingSummary = {
  ok: boolean;
  mergedFiles?: string[];
  comfyQueuedCount?: number;
  comfyFailedCount?: number;
  comfyErrors?: string[];
  error?: string;
};

export type SingleItemProcessingSummary = {
  ok: boolean;
  bracketIndex: number;
  totalBrackets: number;
  mergedFile?: string;
  expectedComfyJobs: number;
  comfyQueuedCount: number;
  comfyFailedCount: number;
  comfyErrors: string[];
  error?: string;
};

type WorkflowNode = {
  inputs?: Record<string, unknown>;
  class_type?: string;
};

function isImageFile(fileName: string): boolean {
  return IMAGE_EXT.has(path.extname(fileName).toLowerCase());
}

function isRawFile(fileName: string): boolean {
  return RAW_EXT.has(path.extname(fileName).toLowerCase());
}

function bracketUsesRawFiles(fileNames: string[]): boolean {
  return fileNames.length > 0 && fileNames.every((name) => isRawFile(name));
}

async function linkOrCopyFile(src: string, dest: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) {
    return;
  }
  try {
    await fs.promises.link(src, dest);
  } catch {
    await fs.promises.copyFile(src, dest);
  }
}

async function removeBracketWorkDir(workDir: string | null): Promise<void> {
  if (!workDir) {
    return;
  }
  try {
    await fs.promises.rm(workDir, { recursive: true, force: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[processingEngine] Failed to remove bracket work dir ${workDir}:`, message);
  }
}

function resolveStraightenedTiffForRaw(
  tempStraightenedDir: string,
  rawFileName: string
): string {
  const stem = path.basename(rawFileName, path.extname(rawFileName));
  const candidates = [
    path.join(tempStraightenedDir, `${stem}.tif`),
    path.join(tempStraightenedDir, `${stem}.tiff`),
    path.join(tempStraightenedDir, `${stem}.TIF`),
    path.join(tempStraightenedDir, `${stem}.TIFF`),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(`RawTherapee output missing for ${rawFileName} in ${tempStraightenedDir}`);
  }
  return found;
}

/**
 * Lens-correct RAW bracket files via RawTherapee CLI into `{bracketDir}/temp_straightened`.
 * Returns SNS-HDR input paths (16-bit TIFFs) and a work directory to delete after merge.
 */
async function prepareStraightenedBracketInputs(params: {
  bracketFileNames: string[];
  selectsDir: string;
  bracketIndex: number;
  localFolderName: string;
}): Promise<{ snsInputs: string[]; workDir: string | null }> {
  const { bracketFileNames, selectsDir, bracketIndex, localFolderName } = params;
  const defaultInputs = bracketFileNames.map((name) => path.join(selectsDir, name));

  if (!bracketUsesRawFiles(bracketFileNames)) {
    return { snsInputs: defaultInputs, workDir: null };
  }

  const rawTherapeeCli = RAW_THERAPEE_CLI_PATH;
  if (!rawTherapeeCli) {
    console.info(
      "[processingEngine] RAW_THERAPEE_CLI_PATH not set; skipping lens correction for bracket",
      bracketIndex
    );
    return { snsInputs: defaultInputs, workDir: null };
  }
  if (!fs.existsSync(rawTherapeeCli)) {
    throw new Error(`RawTherapee CLI not found at ${rawTherapeeCli}`);
  }
  if (!fs.existsSync(LENS_CORRECTION_PP3_PATH)) {
    throw new Error(`Lens correction profile not found at ${LENS_CORRECTION_PP3_PATH}`);
  }

  const bracketDir = path.join(selectsDir, `_bracket_${bracketIndex}`);
  const tempStraightenedDir = path.join(bracketDir, "temp_straightened");
  await fs.promises.rm(bracketDir, { recursive: true, force: true }).catch(() => null);
  await fs.promises.mkdir(tempStraightenedDir, { recursive: true });

  for (const fileName of bracketFileNames) {
    const src = path.join(selectsDir, fileName);
    const dest = path.join(bracketDir, fileName);
    await linkOrCopyFile(src, dest);
  }

  try {
    const rtArgs = [
      "-o",
      tempStraightenedDir,
      "-p",
      LENS_CORRECTION_PP3_PATH,
      "-t",
      "-Y",
      "-c",
      bracketDir,
    ];
    const constructedCommandString = `${quoteArg(rawTherapeeCli)} ${rtArgs.map(quoteArg).join(" ")}`;
    console.log(
      `[processingEngine] Starting RawTherapee CLI for bracket ${bracketIndex}: ${constructedCommandString}`
    );
    await spawnCliWithDiagnostics(rawTherapeeCli, rtArgs, {
      logPrefix: "[CLI RawTherapee]",
      envVar: "RAW_THERAPEE_CLI_PATH",
      label: "rawtherapee-cli",
      context: {
        stage: "rawtherapee",
        localFolderName,
        bracketIndex,
        bracketDir,
        tempStraightenedDir,
        commandPreview: constructedCommandString,
      },
    });

    const snsInputs = bracketFileNames.map((fileName) =>
      resolveStraightenedTiffForRaw(tempStraightenedDir, fileName)
    );
    return { snsInputs, workDir: bracketDir };
  } catch (error) {
    await removeBracketWorkDir(bracketDir);
    throw error;
  }
}

function quoteArg(p: string): string {
  return `"${p.replace(/"/g, '\\"')}"`;
}

function resolveSnsPresetArg(): string {
  const fromExplicitPath = SNS_HDR_PRESET_PATH.trim();
  if (fromExplicitPath) {
    return path.isAbsolute(fromExplicitPath)
      ? fromExplicitPath
      : path.resolve(process.cwd(), fromExplicitPath);
  }

  const presetValue = SNS_HDR_PRESET.trim();
  const looksLikePresetFile = /\.(xrs|prs)$/i.test(presetValue);
  if (!looksLikePresetFile) {
    return presetValue;
  }
  return path.isAbsolute(presetValue) ? presetValue : path.resolve(process.cwd(), presetValue);
}

function createSupabase(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !key) {
    return null;
  }
  // Prefer service_role so local processing continues under tasks RLS.
  return createClient(url, key, { auth: { persistSession: false } });
}

function resolveInternalAppOrigin(): string {
  return (
    process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") ??
    process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/$/, "") ??
    "http://127.0.0.1:3000"
  );
}

function normalizeErrorMessage(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) {
    return value;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const msg = record.message;
    if (typeof msg === "string" && msg.trim()) {
      return msg;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function isEditingLikeStatus(status: string | null | undefined): boolean {
  const normalized = String(status ?? "")
    .trim()
    .toLowerCase();
  return normalized === "editing" || normalized === "processing";
}

function truncateProcessingError(message: string, maxLen = 2000): string {
  const text = message.trim() || "Processing failed.";
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen - 1)}…`;
}

type TaskTimerRow = {
  status?: string | null;
  editing_started_at?: string | null;
  total_editing_seconds?: number | null;
};

function buildEditingTimerStopPayload(currentTask: TaskTimerRow | null | undefined) {
  const startedAt =
    typeof currentTask?.editing_started_at === "string" && currentTask.editing_started_at.trim()
      ? currentTask.editing_started_at.trim()
      : null;
  const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const elapsed = Number.isFinite(startedAtMs)
    ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
    : 0;
  const prevTotal = Number(currentTask?.total_editing_seconds ?? 0);
  return {
    editing_started_at: null as null,
    total_editing_seconds: prevTotal + elapsed,
    elapsedSeconds: elapsed,
  };
}

type SharpConstructor = typeof import("sharp");

let sharpModulePromise: Promise<SharpConstructor> | null = null;

async function getSharp(): Promise<SharpConstructor> {
  if (!sharpModulePromise) {
    sharpModulePromise = import("sharp")
      .then((mod) => mod.default)
      .catch((error) => {
        sharpModulePromise = null;
        throw error;
      });
  }
  return sharpModulePromise;
}

async function loadTimestampBracketsFromDir(
  dirPath: string,
  taskBracketSize?: number | null
): Promise<{ ok: true; brackets: string[][] } | { ok: false; brackets: string[][]; error: string }> {
  try {
    const { buildTimestampBracketsFromDir } = await import("@/lib/bracketGrouping.mjs");
    const brackets = await buildTimestampBracketsFromDir(dirPath, {
      taskBracketSize: taskBracketSize ?? undefined,
    });
    return { ok: true, brackets: Array.isArray(brackets) ? brackets : [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[processingEngine] Failed to group brackets:", message);
    return { ok: false, brackets: [], error: message };
  }
}

function logActiveBracketPipelineStart(params: {
  selectsDir: string;
  bracketIndex: number;
  totalBrackets: number;
  files: string[];
  localFolderName: string;
}) {
  const { selectsDir, bracketIndex, totalBrackets, files, localFolderName } = params;
  const usesRaw = bracketUsesRawFiles(files);
  const extCounts = files.reduce<Record<string, number>>((acc, name) => {
    const ext = path.extname(name).toLowerCase() || "(no-ext)";
    acc[ext] = (acc[ext] ?? 0) + 1;
    return acc;
  }, {});
  console.log(
    `[processingEngine] Bracket [${bracketIndex + 1}/${totalBrackets}] contains ${files.length} files:`,
    files
  );
  console.log("[processingEngine] Bracket pipeline plan", {
    localFolderName,
    selectsDir,
    fileCount: files.length,
    extensions: extCounts,
    rawTherapeeLensCorrection: usesRaw && Boolean(RAW_THERAPEE_CLI_PATH.trim()),
    snsHdrInputsIfRaw:
      usesRaw && RAW_THERAPEE_CLI_PATH.trim()
        ? `${files.length} straightened TIFF(s) from RawTherapee`
        : `${files.length} file(s) sent directly to SNS-HDR`,
  });
  if (files.length > 7) {
    console.warn(
      `[processingEngine] Bracket [${bracketIndex + 1}] has ${files.length} inputs (>7) — expect multi-minute SNS-HDR + RawTherapee runtime.`
    );
  }
}

function failedSingleItemSummary(
  bracketIndex: number,
  totalBrackets: number,
  error: string
): SingleItemProcessingSummary {
  return {
    ok: false,
    bracketIndex,
    totalBrackets,
    expectedComfyJobs: 0,
    comfyQueuedCount: 0,
    comfyFailedCount: 0,
    comfyErrors: [],
    error,
  };
}

function loadWorkflowTemplate(): Record<string, WorkflowNode> {
  const workflowPath = path.join(process.cwd(), "lib", "comfy", "stratocumuclouds_workflow.json");
  if (!fs.existsSync(workflowPath)) {
    throw new Error(`Comfy workflow template not found at ${workflowPath}`);
  }
  const raw = fs.readFileSync(workflowPath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Comfy workflow template is invalid.");
  }
  return parsed as Record<string, WorkflowNode>;
}

function patchSkyReplacementWorkflow(
  workflow: Record<string, WorkflowNode>,
  comfyImageName: string,
  outputPrefix: string
): void {
  const loadImage = workflow["1"];
  const skySegment = workflow["4"];
  const sampler = workflow["9"];
  const saveImage = workflow["11"];
  if (!loadImage?.inputs || !skySegment?.inputs || !sampler?.inputs || !saveImage?.inputs) {
    throw new Error("Sky replacement workflow is missing required nodes.");
  }
  loadImage.inputs.image = comfyImageName;
  skySegment.inputs.prompt = "sky";
  sampler.inputs.seed = Math.floor(Math.random() * 1_000_000_000_000_000);
  saveImage.inputs.filename_prefix = outputPrefix;
}

function validateMergedFilename(filename: string): string {
  const safe = path.basename(filename.trim());
  if (!safe || safe !== filename.trim() || !isImageFile(safe)) {
    throw new Error(`Invalid merged filename: ${filename}`);
  }
  return safe;
}

async function triggerComfyLocally(localFolderName: string, mergedFilename: string): Promise<{ promptId?: string }> {
  const safeFolder = localFolderName.trim();
  if (!safeFolder || safeFolder.includes("..") || /[<>:"|?*]/.test(safeFolder)) {
    throw new Error("Invalid local_folder_name.");
  }
  const safeFilename = validateMergedFilename(mergedFilename);
  const imagePath = path.resolve(PHOTOS_ROOT, safeFolder, "3_Merged", safeFilename);
  const rootResolved = path.resolve(PHOTOS_ROOT);
  if (!imagePath.toLowerCase().startsWith(rootResolved.toLowerCase() + path.sep)) {
    throw new Error("Access denied.");
  }
  console.info(`[processingEngine] Local Comfy source image: ${imagePath}`);
  if (!fs.existsSync(imagePath) || !fs.statSync(imagePath).isFile()) {
    throw new Error(`Merged image not found at local path: ${imagePath}`);
  }

  const comfyInputDir = process.env.COMFYUI_INPUT_DIR?.trim();
  if (!comfyInputDir) {
    throw new Error("COMFYUI_INPUT_DIR is not configured.");
  }
  const inputRoot = path.resolve(comfyInputDir);
  fs.mkdirSync(inputRoot, { recursive: true });
  const resizedFilename = `resized_${Date.now()}_${safeFilename}`.replace(/[^a-zA-Z0-9._-]/g, "_");
  const resizedPath = path.join(inputRoot, resizedFilename);
  const sharp = await getSharp();
  await sharp(imagePath)
    .resize({ width: 2048, height: 2048, fit: "inside" })
    .toFile(resizedPath);

  const outputBaseName = path.basename(safeFilename, path.extname(safeFilename));
  const outputPrefix = path.join(PHOTOS_ROOT, safeFolder, "4_Final", `AI_${outputBaseName}`);
  const workflow = loadWorkflowTemplate();
  patchSkyReplacementWorkflow(workflow, resizedFilename, outputPrefix);

  const comfyRequestPayload = {
    prompt: workflow,
    client_id: randomUUID(),
  };
  const comfyResponse = await fetchWithTimeout(
    COMFY_PROMPT_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(comfyRequestPayload),
    },
    15_000
  );
  const comfyPayload = (await comfyResponse.json().catch(() => null)) as
    | {
        prompt_id?: string;
        error?: unknown;
        detail?: unknown;
        message?: unknown;
      }
    | null;
  if (!comfyResponse.ok) {
    throw new Error(
      normalizeErrorMessage(
        comfyPayload?.message ?? comfyPayload?.detail ?? comfyPayload?.error ?? comfyPayload,
        `ComfyUI error (${comfyResponse.status}).`
      )
    );
  }
  return { promptId: comfyPayload?.prompt_id };
}

function validateShootFolder(
  shootFolderPath: string
): { ok: true; taskRoot: string; localFolderName: string } | { ok: false; error: string } {
  const trimmed = shootFolderPath.trim();
  if (!trimmed) {
    return { ok: false, error: "shootFolderPath is required." };
  }
  const taskRoot = path.resolve(trimmed);
  const rootResolved = path.resolve(PHOTOS_ROOT);
  const rel = path.relative(rootResolved, taskRoot);
  if (rel.startsWith("..") || path.isAbsolute(rel) || !rel) {
    return { ok: false, error: "shootFolderPath must be a folder under PHOTOS_ROOT." };
  }
  return { ok: true, taskRoot, localFolderName: rel };
}

function sanitizeSelectsFileName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return null;
  }
  const base = path.basename(trimmed.replace(/\\/g, "/"));
  if (!base || base === "." || base === "..") {
    return null;
  }
  return base;
}

function positiveBracketCount(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function mergedOutputIsUsable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Preview sync skips already-selected chunks, and that path only knows the
 * preview filename. Merge must ignore that and keep every exposure the worker
 * resolved for the bracket.
 */
function resolveMergeInputFiles(selectsDir: string, requested: string[] | undefined, grouped: string[]): string[] {
  const explicit = (requested ?? [])
    .map((name) => sanitizeSelectsFileName(name))
    .filter((name): name is string => Boolean(name));
  if (explicit.length === 0) {
    return grouped;
  }

  const present: string[] = [];
  const missing: string[] = [];
  for (const name of explicit) {
    if (fs.existsSync(path.join(selectsDir, name))) {
      present.push(name);
    } else {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    console.error("[processingEngine] Merge input files missing in 2_Selects:", missing);
  }
  if (present.length === 0) {
    console.error(
      "[processingEngine] None of the explicit merge inputs exist in 2_Selects; refusing to substitute a shorter regrouped bracket:",
      explicit
    );
    return [];
  }
  if (present.length !== grouped.length || present.some((name, index) => name !== grouped[index])) {
    console.log(
      `[processingEngine] HDR merge will use ${present.length} explicit input file(s) ` +
        `(regrouped bracket had ${grouped.length}; preview skip does not drop exposures):`,
      present
    );
  }
  return present;
}

async function clearMergeTargetsForOverwrite(outFile: string, tempOutFile: string): Promise<void> {
  if (fs.existsSync(tempOutFile)) {
    await fs.promises.unlink(tempOutFile);
  }
  if (fs.existsSync(outFile)) {
    console.log(
      `[processingEngine] Removing existing 3_Merged file so SNS-HDR overwrites it: ${path.basename(outFile)}`
    );
    await fs.promises.unlink(outFile);
  }
}

function mergeCliErrorText(error: unknown): string {
  if (error instanceof CliProcessError) {
    return error.stderr.trim() ? error.stderr : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

async function runSnsHdrMerge(params: {
  snsArgs: string[];
  context: Record<string, unknown>;
  outFile: string;
  tempOutFile: string;
}): Promise<void> {
  await clearMergeTargetsForOverwrite(params.outFile, params.tempOutFile);
  try {
    await spawnCliWithDiagnostics(SNS_HDR_PATH, params.snsArgs, {
      logPrefix: "[CLI SNS-HDR]",
      envVar: "SNSHDR_PATH",
      label: "SNS-HDR",
      // Answer a console "file already exists" prompt if the CLI still asks.
      stdinText: "y\n",
      emitMergeCliError: true,
      context: params.context,
    });
  } catch (error) {
    if (!(error instanceof CliProcessError)) {
      console.error("Merge CLI Error:", mergeCliErrorText(error));
    }
    throw error;
  }
}

function mergedOutputFileName(
  firstFileInGroup: string,
  bracketIndex: number,
  totalBrackets: number
): string {
  const stem = path.basename(firstFileInGroup, path.extname(firstFileInGroup));
  const withoutFrameIndex = stem.replace(/_\d+$/i, "");
  if (totalBrackets <= 1) {
    return `${withoutFrameIndex}-merged.jpg`;
  }
  return `${withoutFrameIndex}-merged-${bracketIndex}.jpg`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rename newest Comfy output (AI_<mergedStem>*) to a clean name, matching /api/auto-merge behavior. */
async function cleanupComfyFinalFilename(params: {
  localFolderName: string;
  mergedFilename: string;
  baseName: string;
  bracketIndex: number;
}): Promise<void> {
  const { localFolderName, mergedFilename, baseName, bracketIndex } = params;
  const finalDir = path.join(PHOTOS_ROOT, localFolderName, "4_Final");
  const mergedStem = path.basename(mergedFilename, path.extname(mergedFilename));
  const comfyPrefix = `AI_${mergedStem}`;

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const entries = await fs.promises.readdir(finalDir, { withFileTypes: true }).catch(() => []);
    const candidates = entries
      .filter((e) => e.isFile() && e.name.startsWith(comfyPrefix))
      .map((e) => e.name);

    if (candidates.length > 0) {
      const stats = await Promise.all(
        candidates.map(async (name) => {
          const fullPath = path.join(finalDir, name);
          const stat = await fs.promises.stat(fullPath);
          return { name, fullPath, mtimeMs: stat.mtimeMs };
        })
      );
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const newest = stats[0]!;
      const ext = path.extname(newest.name) || ".jpg";
      const cleanName = `${baseName}_${bracketIndex}${ext}`;
      const cleanPath = path.join(finalDir, cleanName);

      if (newest.fullPath.toLowerCase() === cleanPath.toLowerCase()) {
        return;
      }

      if (fs.existsSync(cleanPath)) {
        await fs.promises.unlink(cleanPath);
      }
      await fs.promises.rename(newest.fullPath, cleanPath);
      return;
    }

    await sleep(300);
  }
}

function baseNameForCleanup(firstFilename: string): string {
  const stem = path.basename(firstFilename, path.extname(firstFilename));
  const withoutSqi = stem.replace(/_sqi$/i, "");
  const withoutIndex = withoutSqi.replace(/[_-]\d+$/i, "");
  const normalized = withoutIndex.trim().replace(/[<>:"/\\|?*]/g, "_");
  return normalized || "merged";
}

function extractRemovalTargetFromFilename(filename: string): string | null {
  const stem = path.basename(filename, path.extname(filename));
  const match = stem.match(/_rm-([^_.]+)/i);
  if (!match?.[1]) {
    return null;
  }
  return match[1].trim() || null;
}

function shouldRunComfyForFilename(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return COMFY_TRIGGER_TOKENS.some((token) => lower.includes(token));
}

async function enhanceMergedPhotoInPlace(filePath: string): Promise<void> {
  // Pure passthrough: preserve SNS-HDR output exactly as generated by the CLI.
  // No Sharp-based color, contrast, or white-balance changes are applied.
  void filePath;
}

export async function startProcessingSingleItem(
  taskId: string,
  shootFolderPath: string,
  bracketIndex: number,
  options?: {
    taskBracketSize?: number | null;
    forceRemerge?: boolean;
    /** Full raw bracket from the worker. Preview-skip state must not replace this list. */
    inputFiles?: string[];
    totalBrackets?: number;
  }
): Promise<SingleItemProcessingSummary> {
  try {
    void taskId;
    const taskBracketSize = options?.taskBracketSize ?? null;
    const forceRemerge = options?.forceRemerge === true;
    const requestedTotalBrackets = positiveBracketCount(options?.totalBrackets);
    const folderValidation = validateShootFolder(shootFolderPath);
    if (!folderValidation.ok) {
      return failedSingleItemSummary(bracketIndex, 0, folderValidation.error);
    }
    const { taskRoot, localFolderName } = folderValidation;
    const selectsDir = path.join(taskRoot, "2_Selects");
    const mergedDir = path.join(taskRoot, "3_Merged");

    if (!fs.existsSync(selectsDir)) {
      return failedSingleItemSummary(bracketIndex, 0, `Selects folder missing: ${selectsDir}`);
    }

    fs.mkdirSync(mergedDir, { recursive: true });
    const bracketResult = await loadTimestampBracketsFromDir(selectsDir, taskBracketSize);
    if (!bracketResult.ok) {
      return failedSingleItemSummary(
        bracketIndex,
        0,
        `Failed to group selected photos: ${bracketResult.error}`
      );
    }
    const brackets = bracketResult.brackets;
    const groupedTotal = brackets.length;
    const hasExplicitInputs = (options?.inputFiles ?? []).some((name) => sanitizeSelectsFileName(name));
    if (!hasExplicitInputs && groupedTotal === 0) {
      return failedSingleItemSummary(bracketIndex, groupedTotal, "No images found in 2_Selects.");
    }
    if (!Number.isInteger(bracketIndex) || bracketIndex < 0) {
      return failedSingleItemSummary(
        bracketIndex,
        requestedTotalBrackets ?? groupedTotal,
        `Invalid bracket index ${bracketIndex}.`
      );
    }
    if (!hasExplicitInputs && bracketIndex >= groupedTotal) {
      return failedSingleItemSummary(
        bracketIndex,
        groupedTotal,
        `Invalid bracket index ${bracketIndex}. Valid range is 0..${Math.max(0, groupedTotal - 1)}.`
      );
    }

    const grouped = brackets[bracketIndex] ?? [];
    const group = resolveMergeInputFiles(selectsDir, options?.inputFiles, grouped);
    const totalBrackets = requestedTotalBrackets ?? Math.max(groupedTotal, bracketIndex + 1);
    const currentBracketIndex = bracketIndex + 1;
    const firstName = group[0];
    if (!firstName) {
      return failedSingleItemSummary(
        bracketIndex,
        totalBrackets,
        `Bracket ${currentBracketIndex} is empty. Preview skip must not drop the raw file list.`
      );
    }

    logActiveBracketPipelineStart({
      selectsDir,
      bracketIndex,
      totalBrackets,
      files: group,
      localFolderName,
    });

    const snsPreset = resolveSnsPresetArg();
    const originalInputs = group.map((name) => path.join(selectsDir, name));
    const outBaseName = mergedOutputFileName(firstName, currentBracketIndex, totalBrackets);
    const outFile = path.join(mergedDir, outBaseName);

    // ── Resume guard ─────────────────────────────────────────────────────────
    // If this bracket was already merged (e.g. worker was interrupted mid-run),
    // skip the expensive RawTherapee → SNS-HDR pipeline unless the user
    // explicitly queued a rematch (forceRemerge).
    if (mergedOutputIsUsable(outFile) && !forceRemerge) {
      console.log(
        `[Worker Skip] Skipping ${outBaseName}: Reason = output already exists in 3_Merged (resume cache)`
      );
      return {
        ok: true,
        bracketIndex,
        totalBrackets,
        mergedFile: outBaseName,
        expectedComfyJobs: 0,
        comfyQueuedCount: 0,
        comfyFailedCount: 0,
        comfyErrors: [],
      };
    }
    if (fs.existsSync(outFile)) {
      console.log(
        `[processingEngine] Removing existing 3_Merged output ${outBaseName} before overwrite`
      );
      await fs.promises.unlink(outFile);
    }
    // ── End resume guard ─────────────────────────────────────────────────────

    const tempOutFile = path.join(
      mergedDir,
      `${path.basename(outBaseName, path.extname(outBaseName))}.__tmp_${Date.now()}_${Math.random()
        .toString(16)
        .slice(2)}${path.extname(outBaseName) || ".jpg"}`
    );

    let bracketWorkDir: string | null = null;
    let snsInputs = originalInputs;
    try {
      const prepared = await prepareStraightenedBracketInputs({
        bracketFileNames: group,
        selectsDir,
        bracketIndex: currentBracketIndex,
        localFolderName,
      });
      bracketWorkDir = prepared.workDir;
      snsInputs = prepared.snsInputs;
      console.log(
        `[processingEngine] Bracket [${currentBracketIndex}] SNS-HDR will receive ${snsInputs.length} input file(s):`,
        snsInputs.map((p) => path.basename(p))
      );

      if (snsInputs.length === 0) {
        const emptyMessage = `Bracket ${currentBracketIndex} has no input files for SNS-HDR.`;
        console.error("Merge CLI Error:", emptyMessage);
        return failedSingleItemSummary(bracketIndex, totalBrackets, emptyMessage);
      }

      assertCliExecutableExists(SNS_HDR_PATH, { envVar: "SNSHDR_PATH", label: "SNS-HDR" });

      const snsArgs = ["-preset", snsPreset, "-srgb", "-o", tempOutFile, ...snsInputs];
      const constructedCommandString = `${quoteArg(SNS_HDR_PATH)} ${snsArgs.map(quoteArg).join(" ")}`;
      console.log(
        `[processingEngine] Starting SNS-HDR CLI for bracket ${currentBracketIndex} with ${snsInputs.length} file(s): ${constructedCommandString}`
      );

      try {
        await runSnsHdrMerge({
          snsArgs,
          outFile,
          tempOutFile,
          context: {
            localFolderName,
            bracketIndex: currentBracketIndex,
            outFile,
            tempOutFile,
            inputs: snsInputs,
            snsPreset,
            commandPreview: constructedCommandString,
          },
        });
        if (fs.existsSync(outFile)) {
          await fs.promises.unlink(outFile);
        }
        await fs.promises.rename(tempOutFile, outFile);
      } catch (error) {
        const mergeError = mergeCliErrorText(error);
        return failedSingleItemSummary(
          bracketIndex,
          totalBrackets,
          `snsHDR failed on bracket ${currentBracketIndex}: ${mergeError}`
        );
      }
    } finally {
      await removeBracketWorkDir(bracketWorkDir);
    }

    try {
      const restoreExifCmd = [
        quoteArg(EXIFTOOL_PATH),
        "-TagsFromFile",
        quoteArg(originalInputs[0]!),
        "-all:all",
        "-overwrite_original",
        quoteArg(outFile),
      ].join(" ");
      await execAsync(restoreExifCmd, { windowsHide: true });
    } catch (exifError) {
      const message = exifError instanceof Error ? exifError.message : String(exifError);
      const maybeErrno = (exifError as { code?: string } | null)?.code;
      if (!(maybeErrno === "ENOENT" || /not\s+found/i.test(message))) {
        console.warn(
          `[processingEngine] EXIF restore failed for ${outBaseName}; continuing without EXIF metadata.`,
          message
        );
      }
    }

    await enhanceMergedPhotoInPlace(outFile);

    if (!fs.existsSync(outFile)) {
      return failedSingleItemSummary(
        bracketIndex,
        totalBrackets,
        `Merged output missing after pipeline for bracket ${currentBracketIndex}: ${outBaseName}`
      );
    }

    const comfyErrors: string[] = [];
    const runComfy = shouldRunComfyForFilename(outBaseName);
    const expectedComfyJobs = runComfy ? 1 : 0;
    let comfyQueuedCount = 0;
    let comfyFailedCount = 0;

    if (runComfy) {
      try {
        const payload = await triggerComfyLocally(localFolderName, outBaseName);
        comfyQueuedCount += 1;
        console.info(
          `[processingEngine] ComfyUI queued for ${outBaseName}${payload.promptId ? ` (prompt ${payload.promptId})` : ""}.`
        );
        const baseName = baseNameForCleanup(firstName);
        try {
          await cleanupComfyFinalFilename({
            localFolderName,
            mergedFilename: outBaseName,
            baseName,
            bracketIndex: currentBracketIndex,
          });
        } catch (renameErr) {
          console.error("[processingEngine] Comfy output rename skipped:", renameErr);
        }
      } catch (err) {
        comfyFailedCount += 1;
        const errorText =
          err instanceof Error ? `${err.message}${err.stack ? `\n${err.stack}` : ""}` : String(err);
        const detail = `[processingEngine] ComfyUI API failed/not running for ${outBaseName}: ${errorText}`;
        comfyErrors.push(detail);
        console.error(detail);
      }
    }

    return {
      ok: true,
      bracketIndex,
      totalBrackets,
      mergedFile: outBaseName,
      expectedComfyJobs,
      comfyQueuedCount,
      comfyFailedCount,
      comfyErrors,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[processingEngine] startProcessingSingleItem failed:", message, error);
    return failedSingleItemSummary(bracketIndex, 0, message);
  }
}

export async function startProcessing(taskId: string, shootFolderPath: string): Promise<ProcessingSummary> {
  const supabase = createSupabase();
  let taskBracketSize: number | null = null;
  if (supabase) {
    const { data: taskRow } = await supabase
      .from("tasks")
      .select("bracket_size")
      .eq("id", taskId)
      .maybeSingle();
    const raw = taskRow?.bracket_size;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      taskBracketSize = raw;
    }
  }
  const folderValidation = validateShootFolder(shootFolderPath);
  if (!folderValidation.ok) {
    return { ok: false, error: folderValidation.error };
  }
  const { taskRoot, localFolderName } = folderValidation;
  const selectsDir = path.join(taskRoot, "2_Selects");
  const mergedDir = path.join(taskRoot, "3_Merged");

  const setStatus = async (
    status: string,
    extras?: { processing_error?: string | null }
  ) => {
    if (!supabase) {
      console.warn(`[processingEngine] Supabase not configured; skip status "${status}" for task ${taskId}.`);
      return;
    }

    const { data: currentTask, error: readError } = await supabase
      .from("tasks")
      .select("status, editing_started_at, total_editing_seconds")
      .eq("id", taskId)
      .maybeSingle();
    if (readError) {
      console.error(`[processingEngine] Failed to read task ${taskId} before status update:`, readError.message);
    }

    const payload: Record<string, unknown> = { status, ...(extras ?? {}) };
    const currentStatus = typeof currentTask?.status === "string" ? currentTask.status : "";
    const timerRunning =
      typeof currentTask?.editing_started_at === "string" &&
      currentTask.editing_started_at.trim().length > 0;

    if (isEditingLikeStatus(status) && !isEditingLikeStatus(currentStatus)) {
      payload.editing_started_at =
        (timerRunning ? currentTask?.editing_started_at : null) || new Date().toISOString();
      if (payload.total_editing_seconds == null) {
        payload.total_editing_seconds = Number(currentTask?.total_editing_seconds ?? 0);
      }
      if (payload.processing_error === undefined) {
        payload.processing_error = null;
      }
    } else if (!isEditingLikeStatus(status) && (isEditingLikeStatus(currentStatus) || timerRunning)) {
      const stop = buildEditingTimerStopPayload(currentTask);
      payload.editing_started_at = stop.editing_started_at;
      payload.total_editing_seconds = stop.total_editing_seconds;
      console.info(
        `[processingEngine] Accumulating editing timer for task ${taskId}: elapsed=${stop.elapsedSeconds}s, new total=${stop.total_editing_seconds}s.`
      );
    }

    const { error } = await supabase.from("tasks").update(payload).eq("id", taskId);
    if (error) {
      console.error(`[processingEngine] Failed to set status "${status}":`, error.message);
    }
  };

  try {
    await setStatus("Processing");

    if (!fs.existsSync(selectsDir)) {
      throw new Error(`Selects folder missing: ${selectsDir}`);
    }

    fs.mkdirSync(mergedDir, { recursive: true });

    const bracketResult = await loadTimestampBracketsFromDir(selectsDir, taskBracketSize);
    if (!bracketResult.ok) {
      throw new Error(`Failed to group selected photos: ${bracketResult.error}`);
    }
    const brackets = bracketResult.brackets;
    if (brackets.length === 0) {
      throw new Error("No images found in 2_Selects.");
    }
    const mergedOutputs: string[] = [];
    const mergedMeta: Array<{ outBaseName: string; firstName: string; bracketIndex: number }> = [];
    let comfyQueuedCount = 0;
    let comfyFailedCount = 0;
    let bracketIndex = 1;
    const comfyErrors: string[] = [];
    const origin = resolveInternalAppOrigin();
    const snsPreset = resolveSnsPresetArg();
    console.info("[processingEngine] snsHDR diagnostics", {
      snsHdrPath: SNS_HDR_PATH,
      snsHdrExists: fs.existsSync(SNS_HDR_PATH),
      snsHdrPreset: snsPreset,
      snsHdrPresetExists: /\.(xrs|prs)$/i.test(snsPreset) ? fs.existsSync(snsPreset) : "n/a",
      localFolderName,
    });

    const totalBrackets = brackets.length;
    for (const group of brackets) {
      const currentBracketIndex = bracketIndex;
      logActiveBracketPipelineStart({
        selectsDir,
        bracketIndex: currentBracketIndex - 1,
        totalBrackets,
        files: group,
        localFolderName,
      });
      const originalInputs = group.map((name) => path.join(selectsDir, name));
      const firstName = group[0]!;
      const outBaseName = mergedOutputFileName(firstName, currentBracketIndex, totalBrackets);
      const outFile = path.join(mergedDir, outBaseName);
      const tempOutFile = path.join(
        mergedDir,
        `${path.basename(outBaseName, path.extname(outBaseName))}.__tmp_${Date.now()}_${Math.random()
          .toString(16)
          .slice(2)}${path.extname(outBaseName) || ".jpg"}`
      );

      let bracketWorkDir: string | null = null;
      try {
        const prepared = await prepareStraightenedBracketInputs({
          bracketFileNames: group,
          selectsDir,
          bracketIndex: currentBracketIndex,
          localFolderName,
        });
        bracketWorkDir = prepared.workDir;
        const snsInputs = prepared.snsInputs;
        console.log(
          `[processingEngine] Bracket [${currentBracketIndex}] SNS-HDR will receive ${snsInputs.length} input file(s):`,
          snsInputs.map((p) => path.basename(p))
        );

        if (snsInputs.length === 0) {
          const emptyMessage = `Bracket ${currentBracketIndex} has no input files for SNS-HDR.`;
          console.error("Merge CLI Error:", emptyMessage);
          throw new Error(emptyMessage);
        }

        const snsArgs = ["-preset", snsPreset, "-srgb", "-o", tempOutFile, ...snsInputs];
        const constructedCommandString = `${quoteArg(SNS_HDR_PATH)} ${snsArgs.map(quoteArg).join(" ")}`;
        console.log(
          `[processingEngine] Starting SNS-HDR CLI for bracket ${currentBracketIndex} with ${snsInputs.length} file(s): ${constructedCommandString}`
        );
        assertCliExecutableExists(SNS_HDR_PATH, { envVar: "SNSHDR_PATH", label: "SNS-HDR" });
        try {
          await runSnsHdrMerge({
            snsArgs,
            outFile,
            tempOutFile,
            context: {
              localFolderName,
              bracketIndex: currentBracketIndex,
              outFile,
              tempOutFile,
              inputs: snsInputs,
              snsPreset,
              commandPreview: constructedCommandString,
            },
          });
        } catch (error) {
          const mergeError = mergeCliErrorText(error);
          throw new Error(`snsHDR failed on bracket ${currentBracketIndex}: ${mergeError}`);
        }
        if (fs.existsSync(outFile)) {
          await fs.promises.unlink(outFile);
        }
        await fs.promises.rename(tempOutFile, outFile);

        try {
          const restoreExifCmd = [
            quoteArg(EXIFTOOL_PATH),
            "-TagsFromFile",
            quoteArg(originalInputs[0]!),
            "-all:all",
            "-overwrite_original",
            quoteArg(outFile),
          ].join(" ");
          await execAsync(restoreExifCmd, { windowsHide: true });
          console.log("[processingEngine] Restored EXIF data from original bracket");
        } catch (exifError) {
          const message = exifError instanceof Error ? exifError.message : String(exifError);
          const maybeErrno = (exifError as { code?: string } | null)?.code;
          if (maybeErrno === "ENOENT" || /not\s+found/i.test(message)) {
            console.warn("ExifTool not found, skipping metadata injection");
          } else {
            console.warn(
              `[processingEngine] EXIF restore failed for ${outBaseName}; continuing without EXIF metadata.`,
              message
            );
          }
        }

        mergedOutputs.push(outFile);
        mergedMeta.push({ outBaseName, firstName, bracketIndex });
        // Keep SNS-HDR output untouched to avoid channel remapping/color shifts.
        await enhanceMergedPhotoInPlace(outFile);

        const removalTarget = extractRemovalTargetFromFilename(outBaseName);
        if (removalTarget) {
          try {
            const removeRes = await fetchWithTimeout(
              `${origin}/api/ai-remove`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  imagePath: outFile,
                  removalTarget,
                }),
              },
              15_000
            );
            const removePayload = (await removeRes.json().catch(() => null)) as { error?: string } | null;
            if (!removeRes.ok) {
              console.error(
                "[processingEngine] /api/ai-remove failed:",
                removeRes.status,
                removePayload?.error ?? removePayload
              );
            } else {
              console.info(
                `[processingEngine] Queued object removal for ${outBaseName} with target "${removalTarget}".`
              );
            }
          } catch (error) {
            console.error(
              `[processingEngine] /api/ai-remove request failed for ${outBaseName}:`,
              error instanceof Error ? error.message : error
            );
          }
        }
      } finally {
        await removeBracketWorkDir(bracketWorkDir);
      }

      bracketIndex += 1;
    }

    for (const merged of mergedMeta) {
      const runComfy = shouldRunComfyForFilename(merged.outBaseName);
      if (runComfy) {
        try {
          console.info(`[processingEngine] Triggering ComfyUI locally for ${merged.outBaseName}...`);
          const payload = await triggerComfyLocally(localFolderName, merged.outBaseName);
          comfyQueuedCount += 1;
          console.info(
            `[processingEngine] ComfyUI queued for ${merged.outBaseName}${payload.promptId ? ` (prompt ${payload.promptId})` : ""}.`
          );
          const baseName = baseNameForCleanup(merged.firstName);
          try {
            await cleanupComfyFinalFilename({
              localFolderName,
              mergedFilename: merged.outBaseName,
              baseName,
              bracketIndex: merged.bracketIndex,
            });
          } catch (renameErr) {
            console.error("[processingEngine] Comfy output rename skipped:", renameErr);
          }
        } catch (err) {
          comfyFailedCount += 1;
          console.error("RAW COMFY ERROR:", err);
          const errorText =
            err instanceof Error ? `${err.message}${err.stack ? `\n${err.stack}` : ""}` : String(err);
          const detail = `[processingEngine] ComfyUI API failed/not running for ${merged.outBaseName}: ${errorText}`;
          comfyErrors.push(detail);
          console.error(detail);
          console.error(
            `[processingEngine] Local Comfy trigger context for ${merged.outBaseName}: ${JSON.stringify({
              local_folder_name: localFolderName,
              filename: merged.outBaseName,
            })}`
          );
        }
      } else {
        console.info(
          `[processingEngine] Skipped ComfyUI for ${merged.outBaseName} (no trigger token in ${COMFY_TRIGGER_TOKENS.join(", ")}).`
        );
      }
    }

    const missingMerged = mergedOutputs.filter((p) => !fs.existsSync(p));
    if (missingMerged.length > 0 || mergedOutputs.length !== brackets.length) {
      throw new Error(
        `Merged outputs missing after pipeline: expected ${brackets.length}, present ${
          mergedOutputs.length - missingMerged.length
        }. Missing: ${missingMerged.map((p) => path.basename(p)).join(", ") || "unknown"}`
      );
    }

    return {
      ok: true,
      mergedFiles: mergedOutputs.map((p) => path.basename(p)),
      comfyQueuedCount,
      comfyFailedCount,
      comfyErrors,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Processing failed.";
    console.error("[processingEngine]", message);
    await setStatus("Selection Failed", {
      processing_error: truncateProcessingError(message),
    });
    return { ok: false, error: message };
  }
}
