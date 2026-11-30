/** The split view's queue column: how wide it starts, how far it can be dragged, and where the width is kept. */

export const DEFAULT_QUEUE_WIDTH = 380;
export const MIN_QUEUE_WIDTH = 260;
const MAX_QUEUE_WIDTH = 720;
/** The ask always keeps at least this much of the window. */
const MIN_DETAIL_WIDTH = 400;

/** `width` kept between the column's bounds; a narrow window shrinks the upper bound, never below the lower one. */
export function clampQueueWidth(width: number, screenWidth: number): number {
  const max = Math.max(MIN_QUEUE_WIDTH, Math.min(MAX_QUEUE_WIDTH, screenWidth - MIN_DETAIL_WIDTH));
  return Math.round(Math.min(max, Math.max(MIN_QUEUE_WIDTH, width)));
}

const KEY = "paseo-asks.queueWidth";

interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Web's localStorage, so the width survives a restart of the desktop app; absent elsewhere. */
function storage(): Storage | undefined {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage;
  } catch {
    return undefined;
  }
}

let remembered: number | undefined;

/** The width you last dragged the column to, else the default. */
export function rememberedQueueWidth(): number {
  if (remembered === undefined) {
    const stored = Number(storage()?.getItem(KEY));
    remembered = Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_QUEUE_WIDTH;
  }
  return remembered;
}

export function rememberQueueWidth(width: number): void {
  remembered = width;
  try {
    storage()?.setItem(KEY, String(width));
  } catch {
    // Storage full or blocked: the width still holds while the app runs.
  }
}
