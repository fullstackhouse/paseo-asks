export function isFileUrl(url: string): boolean {
  return /^file:/i.test(url);
}

/** A link as Markdown, whatever its label holds. Entities, not backslashes: Paseo reads `\[Q1\]` as a formula. */
export function fileLinkMarkdown({ label, url }: { label: string; url: string }): string {
  const text = label.replace(/\s+/g, " ").replace(/[^\p{L}\p{N} ]/gu, (char) => `&#${char.codePointAt(0)};`);
  return `[${text} ↗](<${new URL(url).href}>)`;
}
