import type {
  AgentToolResult,
  EntryRenderOptions,
  ExtensionAPI,
  KeybindingHints,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import {
  WORKSTREAM_BIND_ENTRY_TYPE,
  type WorkstreamBindEntryData,
} from "../state/session.ts";
import type { WorkstreamToolDetails, WorkstreamToolInput } from "../tools.ts";

export interface MinimalToolRenderContext extends KeybindingHints {
  lastComponent: Component | undefined;
  isError: boolean;
}

export function renderWorkstreamToolCall(
  args: Partial<WorkstreamToolInput>,
  theme: Theme,
  context: MinimalToolRenderContext,
): Component {
  const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
  const parts: string[] = [
    theme.fg("toolTitle", theme.bold("workstream")),
    args.action ? ` ${theme.fg("accent", args.action)}` : "",
  ];
  if (args.slug) parts.push(` ${theme.fg("muted", args.slug)}`);
  if (args.slugs?.length) parts.push(` ${theme.fg("muted", args.slugs.join(", "))}`);
  if (args.issueId) parts.push(` ${theme.fg("dim", `[${args.issueId}]`)}`);
  if (args.title) {
    const clipped = args.title.length > 48 ? `${args.title.slice(0, 45)}…` : args.title;
    parts.push(` ${theme.fg("dim", `"${clipped}"`)}`);
  } else if (args.taskId) {
    parts.push(` ${theme.fg("dim", args.taskId)}`);
  } else if (args.query) {
    const clipped = args.query.length > 40 ? `${args.query.slice(0, 37)}…` : args.query;
    parts.push(` ${theme.fg("dim", `"${clipped}"`)}`);
  }
  text.setText(parts.join(""));
  return text;
}

export function renderWorkstreamToolResult(
  result: AgentToolResult<WorkstreamToolDetails>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: MinimalToolRenderContext,
): Component {
  if (options.isPartial) {
    return new Text(theme.fg("warning", `${result.details?.summary ?? "Updating workstream"}…`), 0, 0);
  }
  const details = result.details;
  if (context.isError || details?.error) {
    const fallback = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    return new Text(theme.fg("error", `✖ ${details?.error ?? fallback}`), 0, 0);
  }

  const lines: string[] = [];
  const summary = details?.summary ?? "Done";
  const driftBadge =
    details?.driftCount && details.driftCount > 0
      ? ` ${theme.fg("warning", `⚠ ${details.driftCount}`)}`
      : "";
  const expandHint = options.expanded
    ? ""
    : ` ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "details")})`)}`;
  lines.push(`${theme.fg("success", "✓")} ${theme.fg("text", summary)}${driftBadge}${expandHint}`);

  if (options.expanded) {
    const body = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    if (body) {
      lines.push("");
      for (const l of body.split("\n")) {
        lines.push(theme.fg("muted", l));
      }
    }
  }

  return new Text(lines.join("\n"), 0, 0);
}

export function registerWorkstreamEntryRenderers(pi: ExtensionAPI): void {
  pi.registerEntryRenderer<WorkstreamBindEntryData>(
    WORKSTREAM_BIND_ENTRY_TYPE,
    (entry, _options: EntryRenderOptions, theme: Theme): Component | undefined => {
      if (entry.data?.carriedOver) {
        return undefined;
      }
      const slug = entry.data?.slug;
      if (!slug) {
        return new Text(theme.fg("dim", "◇ Detached session from active workstream"), 0, 0);
      }
      return new Text(
        `${theme.fg("accent", "◈ Bound session to workstream:")} ${theme.bold(slug)}`,
        0,
        0,
      );
    },
  );
}
