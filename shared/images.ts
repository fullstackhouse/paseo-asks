import { z } from "zod";

/** An image the human attached to an answer: base64 without the `data:` prefix. Mirrors the host's `PluginImage`. */
export const ImageSchema = z.object({ data: z.string(), mimeType: z.string() });
export type AskImage = z.infer<typeof ImageSchema>;

export const MAX_IMAGES = 5;
/** Per image, decoded. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Bytes the base64 decodes to. */
export function decodedSize(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/** `current` plus what of `incoming` fits: none over `MAX_IMAGE_BYTES`, at most `MAX_IMAGES` in all. */
export function addImages(
  current: readonly AskImage[],
  incoming: readonly AskImage[],
): { images: AskImage[]; tooLarge: number; tooMany: number } {
  const fitting = incoming.filter((image) => decodedSize(image.data) <= MAX_IMAGE_BYTES);
  const room = Math.max(0, MAX_IMAGES - current.length);
  return {
    images: [...current, ...fitting.slice(0, room)],
    tooLarge: incoming.length - fitting.length,
    tooMany: Math.max(0, fitting.length - room),
  };
}

/** Why some pasted or picked images were left out, or undefined when all were added. */
export function skippedText({ tooLarge, tooMany }: { tooLarge: number; tooMany: number }): string | undefined {
  const parts = [
    tooLarge ? `${tooLarge} over ${MAX_IMAGE_BYTES / 1024 / 1024} MB` : "",
    tooMany ? `${tooMany} past the limit of ${MAX_IMAGES}` : "",
  ].filter(Boolean);
  if (!parts.length) return undefined;
  const count = tooLarge + tooMany;
  return `Left out ${count} image${count === 1 ? "" : "s"}: ${parts.join(", ")}.`;
}

/** "2 images". */
export function imagesText(count: number): string {
  return `${count} image${count === 1 ? "" : "s"}`;
}
