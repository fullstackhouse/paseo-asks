import type { Ask } from "./asks";

/** Longest text read aloud for one ask; the rest is on screen. */
export const SPOKEN_MAX = 600;

/**
 * What Paseo reads aloud for an ask: its title, the body's first paragraph as plain words (agents are told to open
 * the body with a sentence that reads well aloud), and its buttons. Code, tables, diagrams and links are skipped.
 */
export function spokenText(ask: Pick<Ask, "title" | "body" | "actions" | "status">): string {
  const lead = firstParagraph(ask.body ?? "");
  const options = ask.status === "open" ? optionsLine(ask.actions) : "";
  const text = [sentence(ask.title), lead && sentence(lead), options].filter(Boolean).join(" ");
  return text.length > SPOKEN_MAX ? `${text.slice(0, SPOKEN_MAX).replace(/\s+\S*$/, "")}…` : text;
}

/** The body's opening paragraph as plain words: what a card shows before Details, and what is read aloud. */
export function leadParagraph(markdown: string | undefined): string {
  return firstParagraph(markdown ?? "");
}

function firstParagraph(markdown: string): string {
  const withoutBlocks = markdown.replace(/```[\s\S]*?```/g, "\n\n");
  for (const block of withoutBlocks.split(/\n\s*\n/)) {
    const lines = block
      .split("\n")
      .filter((line) => !/^\s*(\||#|>|<|!\[|-{3,}|\*{3,})/.test(line))
    const list = lines.some((line) => /^\s*([-*+]|\d+\.)\s+/.test(line));
    const text = plain(lines.map((line) => line.replace(/^\s*([-*+]|\d+\.)\s+/, "")).join(list ? "; " : " "));
    if (text) return text;
  }
  return "";
}

/** Markdown inline syntax as the words a listener needs. */
function plain(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|\*|_|~~)(\S[\s\S]*?\S|\S)\1/g, "$2")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…:]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function optionsLine(actions: Ask["actions"]): string {
  const labels = actions
    .filter((action) => action.kind !== "open")
    .map((action) => (action.recommended ? `${action.label}, recommended` : action.label));
  return labels.length ? `Options: ${labels.join("; ")}.` : "";
}
