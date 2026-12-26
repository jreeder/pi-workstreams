import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fillPrompt, loadReviewPrompt } from "./config.ts";
import type { Workstream } from "./schema/model.ts";

/** A note that the user left in a document: `<!-- review: text -->` or `<! text >`. */
export interface ReviewComment {
  /** Path relative to the workstream's folder. */
  file: string;
  /** 1-based line where the comment starts. */
  line: number;
  heading?: string;
  text: string;
  /** The comment with its delimiters. */
  raw: string;
}

const FENCE = /^[ \t]*(?<fence>`{3,}(?=[^`\n]*$)|~{3,})[^\n]*(?:\n[\s\S]*?^[ \t]*\k<fence>[`~]*[ \t]*$|[\s\S]*)/;
const CODE_SPAN = /(?<!`)(?<ticks>`+)(?!`)[^\n]*?(?<!`)\k<ticks>(?!`)/;
const HTML_COMMENT = /<!--(?<html>[\s\S]*?)-->/;
// Ends at the first `>`, and at the latest with the paragraph
const SHORT_COMMENT = /<!(?!--|\[|doctype\b)(?<short>(?:(?!\n[ \t]*\r?\n)[^>])*)>/;
/** Code comes first, so that a comment in it is left alone. */
const TOKENS = new RegExp([FENCE, CODE_SPAN, HTML_COMMENT, SHORT_COMMENT].map((re) => re.source).join("|"), "gim");

/** Removes all comments outside code, and keeps the number of lines. */
export function stripComments(markdown: string): string {
  if (!markdown.includes("<!")) return markdown;
  return markdown.replace(TOKENS, (token, ...args) => {
    const { html, short } = args.at(-1) as Record<string, string | undefined>;
    return html === undefined && short === undefined ? token : token.replace(/[^\n]+/g, "");
  });
}

export function findReviewComments(markdown: string, file: string): ReviewComment[] {
  if (!markdown.includes("<!")) return [];
  const comments: ReviewComment[] = [];
  const headings = findHeadings(markdown);
  for (const match of markdown.matchAll(TOKENS)) {
    const { html, short } = match.groups!;
    const text = (short ?? /^\s*review:([\s\S]*)$/i.exec(html ?? "")?.[1])?.trim();
    if (!text) continue;
    const line = markdown.slice(0, match.index).split("\n").length;
    const heading = headings.findLast((h) => h.line <= line)?.text;
    comments.push({ file, line, heading, text, raw: match[0] });
  }
  return comments;
}

function findHeadings(markdown: string): Array<{ line: number; text: string }> {
  const withoutFences = markdown.replace(TOKENS, (token, ...args) =>
    (args.at(-1) as Record<string, string | undefined>).fence ? token.replace(/[^\n]+/g, "") : token,
  );
  return stripComments(withoutFences)
    .split("\n")
    .flatMap((text, index) => {
      const heading = /^#{1,6}\s+(.+?)\s*$/.exec(text)?.[1];
      return heading ? [{ line: index + 1, text: heading }] : [];
    });
}

const FILE_ORDER = ["context.md", "plan.md", "status.md", "handoff.md"];

/** The open review comments in all Markdown files of a workstream. */
export function readReviewComments(ws: Pick<Workstream, "files">): ReviewComment[] {
  const { dir } = ws.files;
  const rank = (file: string) => (FILE_ORDER.includes(file) ? FILE_ORDER.indexOf(file) : FILE_ORDER.length);
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
      .flatMap((file) => findReviewComments(readFileSync(join(dir, file), "utf8"), file));
  } catch (err) {
    // Another session can archive the workstream at any time.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Such as "2 open review comments (plan.md:12, handoff.md:4)". */
export function describeReviewComments(comments: ReviewComment[]): string {
  const places = comments.map((c) => `${c.file}:${c.line}`).join(", ");
  return `${comments.length} open review comment${comments.length === 1 ? "" : "s"} (${places})`;
}

const DEFAULT_REVIEW_PROMPT = `I left review comments in the workstream's documents:

{{comments}}

Read all of them before you change anything, because one can affect another. Then handle each:

- A question: answer it in your reply. Change the document only if the answer shows that it is wrong or incomplete.
- A requested change: make it, and update what depends on it in the workstream's other files.
- A decision: record it under Decisions in \`context.md\`.
- Unclear, or you disagree: say so in your reply, and leave the comment in the file.

Remove a comment with its delimiters, \`<!-- review: ... -->\` or \`<! ... >\`, once it is handled. Find it by its text, because line numbers shift while you edit. Don't rewrite old entries in \`status.md\`: correct them with a new entry.

This is a review of the documents, so don't start or change any implementation. In your reply, say what you did about each comment, by its number, and then stop.`;

/** The prompt that hands review comments to the agent. Paths are relative to `cwd`. */
export function buildReviewPrompt(ws: Pick<Workstream, "files">, comments: ReviewComment[], cwd: string): string {
  const list = comments.map((comment, index) => {
    const path = relative(cwd, join(ws.files.dir, comment.file));
    const where = comment.heading ? `\`${path}:${comment.line}\`, under "${comment.heading}"` : `\`${path}:${comment.line}\``;
    return `${index + 1}. ${where}: ${comment.text.replace(/\r?\n[ \t]*/g, "\n   ")}`;
  });
  return fillPrompt(loadReviewPrompt() ?? DEFAULT_REVIEW_PROMPT, "comments", list.join("\n"));
}
