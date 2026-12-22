export const MOODBOARD_ELEMENT_TYPES = [
  "note",
  "color",
  "image",
  "link",
  "video",
  "line",
  "drawing",
  "arrow",
  "comment",
  "file",
  "shape",
] as const;

export type MoodboardElementType = (typeof MOODBOARD_ELEMENT_TYPES)[number];

export type MoodboardElementDefaults = {
  w: number;
  h: number;
  content: Record<string, unknown>;
};

/** Visible-center fallback used by the moodboard canvas when it is not mounted. */
export const MOODBOARD_PLACEMENT_ORIGIN = { x: 400, y: 300 } as const;

export const MOODBOARD_ELEMENT_DEFAULTS = {
  note: { w: 240, h: 180, content: { text: "", bgHex: "#fef9c3" } },
  color: { w: 140, h: 140, content: { hex: "#eab308" } },
  image: { w: 320, h: 220, content: { url: "" } },
  link: { w: 320, h: 168, content: { url: "", label: "" } },
  video: { w: 420, h: 280, content: { url: "" } },
  line: {
    w: 280,
    h: 200,
    content: {
      strokeColor: "#52525b",
      strokeWidth: 4,
      curved: false,
      x1: 12,
      y1: 88,
      x2: 88,
      y2: 12,
      qx: 50,
      qy: 20,
    },
  },
  drawing: { w: 340, h: 260, content: { drawingData: { paths: [] }, strokeHex: "#fafafa" } },
  comment: { w: 280, h: 320, content: { text: "", userName: "User", avatarUrl: "" } },
  file: { w: 280, h: 120, content: { url: "", fileName: "" } },
  shape: { w: 200, h: 160, content: { shapeType: "rectangle", fillHex: "#d4d4d8" } },
  arrow: {
    w: 280,
    h: 200,
    content: {
      strokeColor: "#52525b",
      strokeWidth: 4,
      curved: false,
      x1: 12,
      y1: 88,
      x2: 88,
      y2: 12,
      qx: 50,
      qy: 20,
    },
  },
} as const satisfies Record<MoodboardElementType, MoodboardElementDefaults>;

export function freshMoodboardElementContent(type: MoodboardElementType): Record<string, unknown> {
  return JSON.parse(JSON.stringify(MOODBOARD_ELEMENT_DEFAULTS[type].content)) as Record<string, unknown>;
}

export type MoodboardElementRecord = {
  id: string;
  moodboard_id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  z_index: number;
  content: Record<string, unknown>;
};

function num(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function normalizeMoodboardElement(row: Record<string, unknown>): MoodboardElementRecord {
  const rawType = row.type ?? row.element_type ?? "note";
  const contentRaw = row.content;
  const content =
    contentRaw && typeof contentRaw === "object" && !Array.isArray(contentRaw)
      ? (contentRaw as Record<string, unknown>)
      : {};

  return {
    id: String(row.id),
    moodboard_id: String(row.moodboard_id),
    type: String(rawType),
    x: num(row.x),
    y: num(row.y),
    width: num(row.width, 200),
    height: num(row.height, 160),
    z_index: Math.round(num(row.z_index, 0)),
    content,
  };
}
