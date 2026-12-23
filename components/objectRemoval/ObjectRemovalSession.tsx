"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import {
  DEFAULT_FLUX_FILL_PROMPT,
  type ObjectRemovalQuality,
} from "@/lib/comfy/objectRemovalOptions";

type RemovalMode = "mask" | "prompt";
type BrushMode = "brush" | "eraser";

type ObjectRemovalSessionProps = {
  enabled: boolean;
  imageUrl: string;
  filename: string;
  taskId?: string;
  localFolderName?: string;
  storagePath?: string;
  children: (api: { canvas: ReactNode; controls: ReactNode }) => ReactNode;
};

type ObjectRemovalDialogProps = {
  imageUrl: string;
  filename: string;
  taskId?: string;
  localFolderName?: string;
  storagePath?: string;
  onClose: () => void;
};

const PROMPT_PRESETS = [
  "cars",
  "trash bin",
  "power line",
  "cables",
];

const buttonSecondary =
  "inline-flex h-10 items-center justify-center rounded-lg border border-zinc-300 bg-white px-3 text-sm font-semibold text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";
const buttonPrimary =
  "inline-flex h-11 w-full items-center justify-center rounded-lg bg-zinc-900 px-4 text-sm font-semibold text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";
const choiceSelected =
  "inline-flex h-full min-h-11 w-full items-center justify-center rounded-lg bg-zinc-900 px-2 py-2 text-center text-sm font-semibold leading-tight text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";
const choiceIdle =
  "inline-flex h-full min-h-10 w-full items-center justify-center rounded-lg border border-zinc-300 bg-white px-2 py-2 text-center text-sm font-semibold leading-tight text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";

function qualityHint(quality: ObjectRemovalQuality): string {
  switch (quality) {
    case "lama":
      return "About 1–5 seconds. Best for cables, spots, clutter, sky, walls, and floors.";
    case "flux_fill":
      return "Slower, finer detail. Best for cars, furniture, and textured backgrounds.";
    default: {
      const exhaustive: never = quality;
      return exhaustive;
    }
  }
}

function removalStatus(mode: RemovalMode, quality: ObjectRemovalQuality): string {
  switch (quality) {
    case "lama":
      return mode === "mask" ? "Removing the painted area…" : "Finding that object and removing it…";
    case "flux_fill":
      return mode === "mask" ? "Filling the painted area…" : "Finding that object and filling the background…";
    default: {
      const exhaustive: never = quality;
      return exhaustive;
    }
  }
}

function removalHelp(mode: RemovalMode, quality: ObjectRemovalQuality): string {
  switch (quality) {
    case "lama":
      return mode === "mask"
        ? "Paint covers the object. Fast mode removes it with LaMa and stitches the repair back at full resolution."
        : "Name the object. ComfyUI finds it with GroundingDINO and SAM, then LaMa removes it at full resolution.";
    case "flux_fill":
      return mode === "mask"
        ? "Paint covers the object. High Quality fills that area with FLUX and stitches it back at full resolution."
        : "Name the object. ComfyUI finds it with GroundingDINO and SAM, then FLUX Fill rebuilds the background at full resolution.";
    default: {
      const exhaustive: never = quality;
      return exhaustive;
    }
  }
}

function canvasHasInk(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext("2d");
  if (!ctx || canvas.width === 0 || canvas.height === 0) {
    return false;
  }
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let index = 3; index < data.length; index += 4) {
    if ((data[index] ?? 0) > 16) {
      return true;
    }
  }
  return false;
}

function exportMaskBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  const exportCanvas = document.createElement("canvas");
  exportCanvas.width = canvas.width;
  exportCanvas.height = canvas.height;
  const exportCtx = exportCanvas.getContext("2d");
  const sourceCtx = canvas.getContext("2d");
  if (!exportCtx || !sourceCtx) {
    return Promise.reject(new Error("Draw a mask over the object you want to remove."));
  }
  exportCtx.fillStyle = "#000000";
  exportCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
  const source = sourceCtx.getImageData(0, 0, canvas.width, canvas.height);
  const exported = exportCtx.createImageData(exportCanvas.width, exportCanvas.height);
  for (let index = 0; index < source.data.length; index += 4) {
    const painted = (source.data[index + 3] ?? 0) > 16;
    const value = painted ? 255 : 0;
    exported.data[index] = value;
    exported.data[index + 1] = value;
    exported.data[index + 2] = value;
    exported.data[index + 3] = 255;
  }
  exportCtx.putImageData(exported, 0, 0);
  return new Promise((resolve, reject) => {
    exportCanvas.toBlob((blob) => {
      if (!blob || blob.size === 0) {
        reject(new Error("Draw a mask over the object you want to remove."));
        return;
      }
      resolve(blob);
    }, "image/png");
  });
}

export function ObjectRemovalSession({
  enabled,
  imageUrl,
  filename,
  taskId = "",
  localFolderName = "",
  storagePath = "",
  children,
}: ObjectRemovalSessionProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const undoRef = useRef<ImageData[]>([]);
  const previewIdRef = useRef<string | null>(null);
  const aliveRef = useRef(true);

  const [mode, setMode] = useState<RemovalMode>("mask");
  const [quality, setQuality] = useState<ObjectRemovalQuality>("lama");
  const [fillPrompt, setFillPrompt] = useState(DEFAULT_FLUX_FILL_PROMPT);
  const [brushMode, setBrushMode] = useState<BrushMode>("brush");
  const [brushSize, setBrushSize] = useState(40);
  const [prompt, setPrompt] = useState("");
  const [hasInk, setHasInk] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [isBusy, setIsBusy] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [isComparing, setIsComparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    previewIdRef.current = previewId;
  }, [previewId]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      const id = previewIdRef.current;
      if (id) {
        void fetch(`/api/comfy/preview?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      }
    };
  }, []);

  useEffect(() => {
    const viewer = containerRef.current;
    if (!viewer) {
      return;
    }
    const update = () => {
      const rect = viewer.getBoundingClientRect();
      setViewport({
        width: Math.max(0, Math.floor(rect.width - 8)),
        height: Math.max(0, Math.floor(rect.height - 8)),
      });
    };
    const frame = requestAnimationFrame(update);
    const observer = new ResizeObserver(update);
    observer.observe(viewer);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [enabled, previewUrl, imageUrl]);

  useEffect(() => {
    if (!imageUrl) {
      return;
    }
    const image = new window.Image();
    let cancelled = false;
    image.onload = () => {
      if (!cancelled) {
        setNaturalSize({ width: image.naturalWidth || 0, height: image.naturalHeight || 0 });
      }
    };
    image.onerror = () => {
      if (!cancelled) {
        setNaturalSize({ width: 0, height: 0 });
      }
    };
    image.src = imageUrl;
    return () => {
      cancelled = true;
    };
  }, [imageUrl]);

  const fitted = (() => {
    const maxWidth = Math.max(viewport.width, 280);
    const maxHeight = Math.max(viewport.height, 240);
    if (!imageUrl || !naturalSize.width || !naturalSize.height) {
      return { width: maxWidth, height: Math.min(maxHeight, 480) };
    }
    const scale = Math.min(maxWidth / naturalSize.width, maxHeight / naturalSize.height, 1);
    return {
      width: Math.max(1, Math.floor(naturalSize.width * scale)),
      height: Math.max(1, Math.floor(naturalSize.height * scale)),
    };
  })();

  const maskKey = `${imageUrl}|${fitted.width}|${fitted.height}|${previewUrl ?? ""}`;
  const [seenMaskKey, setSeenMaskKey] = useState(maskKey);
  if (seenMaskKey !== maskKey) {
    setSeenMaskKey(maskKey);
    setHasInk(false);
    setCanUndo(false);
  }

  useEffect(() => {
    undoRef.current = [];
  }, [maskKey]);

  const clearMask = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    undoRef.current = [];
    setCanUndo(false);
    setHasInk(false);
    drawingRef.current = false;
    lastPointRef.current = null;
  }, []);

  const discardPreview = useCallback(async (id: string | null) => {
    if (!id) {
      return;
    }
    await fetch(`/api/comfy/preview?id=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
  }, []);

  const pointFromEvent = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return null;
    }
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (event.clientX - rect.left) * scaleX,
      y: (event.clientY - rect.top) * scaleY,
    };
  };

  const paint = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) {
      return;
    }
    ctx.globalCompositeOperation = brushMode === "eraser" ? "destination-out" : "source-over";
    ctx.strokeStyle = "rgba(255, 0, 0, 0.55)";
    ctx.fillStyle = "rgba(255, 0, 0, 0.55)";
    ctx.lineWidth = brushSize;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.globalCompositeOperation = "source-over";
  };

  const pushUndo = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || canvas.width === 0 || canvas.height === 0) {
      return;
    }
    undoRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    if (undoRef.current.length > 30) {
      undoRef.current.shift();
    }
    setCanUndo(true);
  };

  const undo = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const snapshot = undoRef.current.pop();
    if (!canvas || !ctx || !snapshot) {
      setCanUndo(false);
      return;
    }
    ctx.putImageData(snapshot, 0, 0);
    setCanUndo(undoRef.current.length > 0);
    setHasInk(canvasHasInk(canvas));
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (mode !== "mask" || previewUrl) {
      return;
    }
    const point = pointFromEvent(event);
    if (!point) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    pushUndo();
    drawingRef.current = true;
    lastPointRef.current = point;
    paint(point, point);
    setHasInk(true);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) {
      return;
    }
    const point = pointFromEvent(event);
    const last = lastPointRef.current;
    if (!point || !last) {
      return;
    }
    paint(last, point);
    lastPointRef.current = point;
  };

  const stopDrawing = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    drawingRef.current = false;
    lastPointRef.current = null;
    const canvas = canvasRef.current;
    if (canvas) {
      setHasInk(canvasHasInk(canvas));
    }
  };

  const generate = async () => {
    if (!enabled || isBusy) {
      return;
    }
    if (mode === "mask" && !hasInk) {
      setError("Paint over the object you want to remove, or switch to Describe and name it.");
      setMessage(null);
      return;
    }
    if (mode === "prompt" && !prompt.trim()) {
      setError("Describe what to remove, for example “cars” or “trash bin”.");
      setMessage(null);
      return;
    }
    if (!imageUrl && !storagePath) {
      setError("Load a photo before removing an object.");
      setMessage(null);
      return;
    }

    setIsBusy(true);
    setError(null);
    setMessage(removalStatus(mode, quality));
    setIsComparing(false);
    const previousPreview = previewId;
    const previousUrl = previewUrl;
    setPreviewId(null);
    setPreviewUrl(null);
    previewIdRef.current = null;

    try {
      const form = new FormData();
      form.set("mode", mode);
      form.set("quality", quality);
      form.set("prompt", prompt.trim());
      form.set("fillPrompt", quality === "flux_fill" ? fillPrompt.trim() : "");
      form.set("filename", filename || "photo.jpg");
      form.set("taskId", taskId);
      form.set("localFolderName", localFolderName);
      form.set("storagePath", storagePath);
      if (mode === "mask" && canvasRef.current) {
        form.set("mask", await exportMaskBlob(canvasRef.current), "mask.png");
      }
      const canReadOnServer = Boolean(storagePath.trim() || (localFolderName.trim() && filename.trim()));
      if (!canReadOnServer) {
        const imageResponse = await fetch(imageUrl);
        if (!imageResponse.ok) {
          throw new Error("Could not read the photo to edit.");
        }
        const imageBlob = await imageResponse.blob();
        if (imageBlob.size > 4_000_000) {
          throw new Error(
            "This photo is too large to upload from the browser. Open it from the shoot’s merged photos so Workflow can read it from storage."
          );
        }
        form.set("image", imageBlob, filename || "photo.jpg");
      }

      const response = await fetch("/api/ai-inpaint", { method: "POST", body: form });
      const payload = (await response.json().catch(() => null)) as
        | { previewUrl?: string; previewId?: string; error?: string }
        | null;
      if (!aliveRef.current) {
        if (payload?.previewId) {
          await discardPreview(payload.previewId);
        }
        return;
      }
      if (!response.ok || !payload?.previewUrl || !payload.previewId) {
        throw new Error(payload?.error || "Object removal failed. The original photo was not changed.");
      }
      await discardPreview(previousPreview);
      setPreviewId(payload.previewId);
      setPreviewUrl(payload.previewUrl);
      previewIdRef.current = payload.previewId;
      setMessage("Preview ready. Nothing is saved until you confirm. Discard leaves the original untouched.");
      if (mode === "mask") {
        clearMask();
      }
    } catch (caught) {
      if (previousPreview) {
        setPreviewId(previousPreview);
        setPreviewUrl(previousUrl);
        previewIdRef.current = previousPreview;
      }
      setError(caught instanceof Error ? caught.message : "Object removal failed. The original photo was not changed.");
      setMessage(null);
    } finally {
      if (aliveRef.current) {
        setIsBusy(false);
      }
    }
  };

  const discard = async () => {
    const id = previewId;
    setPreviewId(null);
    setPreviewUrl(null);
    setIsComparing(false);
    previewIdRef.current = null;
    setMessage("Preview discarded. The original photo was not changed.");
    setError(null);
    await discardPreview(id);
  };

  const save = async () => {
    if (!previewId) {
      return;
    }
    setIsSaving(true);
    setError(null);
    try {
      const response = await fetch("/api/comfy/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previewId }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { success?: boolean; newFilename?: string; error?: string; location?: string }
        | null;
      if (!response.ok || !payload?.success || !payload.newFilename) {
        throw new Error(payload?.error || "The edit could not be saved. The original photo was not changed.");
      }
      previewIdRef.current = null;
      setPreviewId(null);
      setPreviewUrl(null);
      setIsComparing(false);
      const where =
        payload.location === "studio"
          ? "Saved in the studio edits folder because this photo was not in a shoot folder."
          : "Saved next to the original. The original file was not overwritten.";
      setMessage(`${where} File: ${payload.newFilename}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The edit could not be saved. The original photo was not changed.");
    } finally {
      setIsSaving(false);
    }
  };

  const showMask = enabled && mode === "mask" && !previewUrl && Boolean(imageUrl);
  const displaySrc = previewUrl && !isComparing ? previewUrl : imageUrl;

  const canvas = (
    <div className="flex w-full flex-col items-center gap-3">
      <div
        ref={containerRef}
        className="relative flex min-h-[52vh] w-full items-center justify-center"
      >
        {displaySrc ? (
          <div className="relative" style={{ width: fitted.width, height: fitted.height }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={displaySrc}
              alt={previewUrl && !isComparing ? "Edited preview" : filename || "Original photo"}
              className="h-full w-full rounded-lg object-contain shadow-lg shadow-black/20"
              draggable={false}
            />
            {showMask ? (
              <canvas
                ref={canvasRef}
                width={fitted.width}
                height={fitted.height}
                className="absolute inset-0 cursor-crosshair touch-none rounded-lg"
                aria-label="Paint a mask over the object to remove"
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={stopDrawing}
                onPointerCancel={stopDrawing}
                onContextMenu={(event) => event.preventDefault()}
              />
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">Load a photo to remove an object.</p>
        )}
        {isBusy ? (
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-zinc-950/50 text-sm font-semibold text-white">
            Generating preview…
          </div>
        ) : null}
        {previewUrl ? (
          <button
            type="button"
            onPointerDown={(event) => {
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              setIsComparing(true);
            }}
            onPointerUp={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
              setIsComparing(false);
            }}
            onPointerCancel={() => setIsComparing(false)}
            aria-pressed={isComparing}
            className={`absolute bottom-4 left-1/2 z-20 inline-flex h-10 -translate-x-1/2 touch-none select-none items-center justify-center rounded-lg px-4 text-sm font-semibold text-white shadow-lg transition ${
              isComparing
                ? "bg-amber-600"
                : "bg-zinc-900/90 hover:bg-zinc-900 dark:bg-zinc-100/90 dark:text-zinc-900 dark:hover:bg-zinc-100"
            }`}
          >
            {isComparing ? "Showing original" : "Compare"}
          </button>
        ) : null}
      </div>
      {previewUrl ? (
        <div className="flex w-full flex-wrap items-center justify-center gap-2">
          <button type="button" onClick={() => void discard()} disabled={isSaving} className={buttonSecondary}>
            Discard
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={isSaving}
            className="inline-flex h-10 items-center justify-center rounded-lg bg-emerald-600 px-4 text-sm font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-500 dark:text-zinc-950 dark:hover:bg-emerald-400"
          >
            {isSaving ? "Saving…" : "Save edited copy"}
          </button>
        </div>
      ) : null}
      <p className="text-center text-[11px] text-zinc-500 dark:text-zinc-400">
        {previewUrl
          ? "Hold Compare to see the original. Save writes a -edited copy beside it and does not overwrite the original."
          : "A preview is generated first. Cancel or discard does not write a file."}
      </p>
    </div>
  );

  const controls = (
    <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
        Object Removal
      </p>
      <div className="grid gap-2">
        <button
          type="button"
          aria-pressed={quality === "lama"}
          onClick={() => setQuality("lama")}
          className={quality === "lama" ? choiceSelected : choiceIdle}
        >
          Fast (Clean)
        </button>
        <button
          type="button"
          aria-pressed={quality === "flux_fill"}
          onClick={() => setQuality("flux_fill")}
          className={quality === "flux_fill" ? choiceSelected : choiceIdle}
        >
          High Quality (FLUX Fill)
        </button>
      </div>
      <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">{qualityHint(quality)}</p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <button
          type="button"
          aria-pressed={mode === "mask"}
          onClick={() => setMode("mask")}
          className={mode === "mask" ? buttonPrimary : buttonSecondary}
        >
          Paint mask
        </button>
        <button
          type="button"
          aria-pressed={mode === "prompt"}
          onClick={() => setMode("prompt")}
          className={mode === "prompt" ? buttonPrimary : buttonSecondary}
        >
          Describe
        </button>
      </div>
      {mode === "mask" ? (
        <div className="mt-3 space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              aria-pressed={brushMode === "brush"}
              onClick={() => setBrushMode("brush")}
              className={brushMode === "brush" ? buttonPrimary : buttonSecondary}
            >
              Brush
            </button>
            <button
              type="button"
              aria-pressed={brushMode === "eraser"}
              onClick={() => setBrushMode("eraser")}
              className={brushMode === "eraser" ? buttonPrimary : buttonSecondary}
            >
              Eraser
            </button>
          </div>
          <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
            Brush size ({brushSize}px)
            <input
              type="range"
              min={8}
              max={160}
              step={1}
              value={brushSize}
              onChange={(event) => setBrushSize(Number(event.target.value) || 40)}
              className="mt-1 h-10 w-full accent-zinc-900 dark:accent-zinc-100"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={undo} disabled={!canUndo} className={buttonSecondary}>
              Undo
            </button>
            <button type="button" onClick={clearMask} className={buttonSecondary}>
              Clear
            </button>
          </div>
        </div>
      ) : null}
      {mode === "prompt" ? (
        <>
          <label className="mt-3 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
            What to remove
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="cars, trash bin, power line"
              className="mt-1 h-24 w-full resize-y rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </label>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {PROMPT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setPrompt(preset)}
                className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                {preset}
              </button>
            ))}
          </div>
        </>
      ) : null}
      {quality === "flux_fill" ? (
        <label className="mt-3 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
          Background
          <textarea
            value={fillPrompt}
            onChange={(event) => setFillPrompt(event.target.value)}
            placeholder={DEFAULT_FLUX_FILL_PROMPT}
            className="mt-1 h-24 w-full resize-y rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          />
          <span className="mt-1 block text-[11px] font-normal text-zinc-500 dark:text-zinc-400">
            Describes the replacement. Clear it to use a neutral photographic fill.
          </span>
        </label>
      ) : null}
      <button
        type="button"
        onClick={() => void generate()}
        disabled={isBusy || (mode === "mask" ? !hasInk : !prompt.trim())}
        className={`${buttonPrimary} mt-4`}
      >
        {isBusy ? "Generating preview…" : "Generate preview"}
      </button>
      <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">{removalHelp(mode, quality)}</p>
      {message ? <p className="mt-2 text-xs text-emerald-600 dark:text-emerald-400">{message}</p> : null}
      {error ? <p className="mt-2 text-xs text-red-600 dark:text-red-400">{error}</p> : null}
    </div>
  );

  return children({ canvas, controls });
}

export function ObjectRemovalDialog({
  imageUrl,
  filename,
  taskId,
  localFolderName,
  storagePath,
  onClose,
}: ObjectRemovalDialogProps) {
  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 p-3 sm:p-4" onClick={(event) => {
      event.stopPropagation();
      onClose();
    }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="object-removal-title"
        onClick={(event) => event.stopPropagation()}
        className="max-h-[94vh] w-full max-w-6xl overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl dark:bg-zinc-900 sm:p-6"
      >
        <ObjectRemovalSession
          enabled
          imageUrl={imageUrl}
          filename={filename}
          taskId={taskId}
          localFolderName={localFolderName}
          storagePath={storagePath}
        >
          {({ canvas, controls }) => (
            <>
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <h2 id="object-removal-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                    Remove object
                  </h2>
                  <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
                    Preview the edit, then save a copy beside the original. Closing this discards the preview.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-md px-2 py-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  aria-label="Close"
                >
                  ✕
                </button>
              </div>
              <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(260px,1fr)]">
                <div className="rounded-2xl border border-zinc-200 bg-zinc-100 p-3 dark:border-zinc-800 dark:bg-zinc-950">
                  {canvas}
                </div>
                <aside>{controls}</aside>
              </div>
            </>
          )}
        </ObjectRemovalSession>
      </div>
    </div>
  );
}
