/** Client-facing gallery links must always use production, never localhost/Electron. */
export const PUBLIC_GALLERY_BASE_URL = "https://workflow.abowserphoto.com";

export function buildPublicGalleryUrl(shootId: string): string {
  const trimmed = shootId.trim();
  if (!trimmed) {
    return "";
  }
  return `${PUBLIC_GALLERY_BASE_URL}/gallery/${trimmed}`;
}
