export type QueuedPostPresence = {
  id?: string | null;
  status?: string | null;
} | null | undefined;

export type QueuedPublishDecision = "publish" | "skip";

/**
 * The local worker and Vercel cron may publish a post only while its
 * scheduler row still exists and is still in the local queue (`scheduled`).
 * A missing row (deleted) or any other status is a skip: do not call
 * Instagram, Meta, or TikTok.
 */
export function decideQueuedPublish(row: QueuedPostPresence): QueuedPublishDecision {
  const id = typeof row?.id === "string" ? row.id.trim() : "";
  if (!id) {
    return "skip";
  }
  const status = typeof row?.status === "string" ? row.status.trim() : "";
  if (status !== "scheduled") {
    return "skip";
  }
  return "publish";
}
