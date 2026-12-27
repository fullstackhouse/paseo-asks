import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Action } from "../shared/asks";
import { isFileUrl } from "../shared/links";

/** Schemes Paseo never opens (its `classifyLink`): a click on one does nothing, and nobody is told. */
const BLOCKED = /^(javascript|vbscript|data|blob|about|smb|afp|nfs|ms-msdt|search-ms|ms-appinstaller|mhtml|intent|content|android-app):/i;
/** The `paseo://` links Paseo routes; any other is ignored too. */
const PASEO_ROUTE = /^paseo:\/\/(h\/[^/?#]+\/(agent|workspace)\/[^/?#]+|settings(\/(general|hosts|appearance|sidebar|chat|shortcuts|notifications|about))?|sessions|schedules|open-project|new)\/?$/i;
/** `localhost:3000` parses as a URL whose scheme is `localhost:`. */
const HOST_AND_PORT = /^(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+):\d+(?:[/?#]|$)/i;

export const URL_ERROR = "Not a full URL. Use https://…, or file:///absolute/path for a file on this machine";

export type FileKind = "file" | "directory" | "missing" | "unreadable";

function kindOnDisk(path: string): FileKind {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat ? (stat.isDirectory() ? "directory" : "file") : "missing";
  } catch {
    return "unreadable";
  }
}

/** Why a click on the URL would open nothing, and what to use instead; null when it opens. */
export function linkProblem(url: string, kindOf: (path: string) => FileKind = kindOnDisk): string | null {
  if (isFileUrl(url)) return fileProblem(url, kindOf);
  // Codex writes files it saw in its sandbox this way.
  if (/^sandbox:\//i.test(url)) return `use file://${url.slice("sandbox:".length)}`;
  if (HOST_AND_PORT.test(url)) return `it has no scheme: use http://${url}`;
  if (BLOCKED.test(url)) return `Paseo doesn't open ${url.slice(0, url.indexOf(":") + 1)} links: use https://…, or save it to a file and link file:///absolute/path`;
  if (/^paseo:/i.test(url) && !PASEO_ROUTE.test(url)) return "Paseo has no such screen: use paseo://h/<server id>/agent/<agent id> or paseo://h/<server id>/workspace/<workspace id>";
  return null;
}

function fileProblem(url: string, kindOf: (path: string) => FileKind): string | null {
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch {
    return "it isn't a file on this machine: use file:///absolute/path";
  }
  let kind = kindOf(path);
  // Paseo opens `file:///a.ts:42` at the line.
  if (kind === "missing" && !new URL(url).hash) kind = kindOf(path.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, ""));
  if (kind === "missing") return `${path} doesn't exist: link the file's absolute path in a checkout that keeps it`;
  if (kind === "unreadable") return `${path} can't be read`;
  if (kind === "directory") return `${path} is a folder: link a file in it, such as its index.html`;
  return null;
}

/**
 * Refuses links and "open" buttons that would open nothing when clicked. A file opens only from `links`: the host shows
 * it through its Markdown, which a button can't use.
 */
export function checkLinks(links: readonly { label: string; url: string }[], actions: readonly { label: string; kind: Action["kind"]; url?: string }[]): void {
  const problems: string[] = [];
  for (const { label, url } of links) {
    const problem = linkProblem(url);
    if (problem) problems.push(`Link "${label}" (${url}) can't open: ${problem}.`);
  }
  for (const { label, kind, url } of actions) {
    if (kind !== "open" || !url) continue;
    const problem = linkProblem(url) ?? (isFileUrl(url) ? 'a button can\'t open a file: put this URL in "links" instead and drop the button' : null);
    if (problem) problems.push(`Action "${label}" (${url}) can't open: ${problem}.`);
  }
  if (problems.length) throw new Error(`Nothing was saved. ${problems.join(" ")}`);
}
