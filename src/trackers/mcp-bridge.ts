import type { RemoteIssue, TrackerConfig } from "../schema/model.ts";
import {
  classifyStatusCategory,
  type CreateRemoteIssueInput,
  type IssueTrackerAdapter,
  type ToolCallResult,
  type TrackerRuntime,
} from "./types.ts";

const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]{1,15}-\d+$/;

function findTool(runtime: TrackerRuntime, suffix: string): string | null {
  const names = runtime.availableToolNames?.() ?? [];
  const exact = names.find((n) => n === `mcp__mcp_atlassian__${suffix}`);
  if (exact) return exact;
  return names.find((n) => n.endsWith(`__${suffix}`)) ?? null;
}

function parseJsonPayload(res: ToolCallResult): Record<string, unknown> {
  if (res.structuredContent && typeof res.structuredContent === "object") {
    const sc = res.structuredContent as Record<string, unknown>;
    if (typeof sc.result === "string") {
      try {
        return JSON.parse(sc.result) as Record<string, unknown>;
      } catch {
        // fall through
      }
    }
    return sc;
  }
  const trimmed = res.text.trim();
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { rawText: trimmed };
  }
}

function extractString(obj: unknown, ...keys: string[]): string | undefined {
  let cur: unknown = obj;
  for (const key of keys) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "string" && cur.trim().length > 0 ? cur.trim() : undefined;
}

function mapJiraIssue(raw: Record<string, unknown>, fallbackId: string): RemoteIssue {
  const issueObj =
    raw.issue && typeof raw.issue === "object" ? (raw.issue as Record<string, unknown>) : raw;
  const fields =
    issueObj.fields && typeof issueObj.fields === "object"
      ? (issueObj.fields as Record<string, unknown>)
      : issueObj;

  const id = extractString(issueObj, "key") ?? extractString(fields, "key") ?? fallbackId;
  const title =
    extractString(issueObj, "summary") ??
    extractString(fields, "summary") ??
    id;
  const status =
    extractString(issueObj, "status", "name") ??
    extractString(issueObj, "status") ??
    extractString(fields, "status", "name") ??
    extractString(fields, "status") ??
    "Unknown";
  const url = extractString(issueObj, "url") ?? extractString(issueObj, "self");
  const description =
    extractString(issueObj, "description") ?? extractString(fields, "description");
  const assignee =
    extractString(issueObj, "assignee", "display_name") ??
    extractString(issueObj, "assignee", "displayName") ??
    extractString(fields, "assignee", "displayName") ??
    extractString(issueObj, "assignee");
  const issueType =
    extractString(issueObj, "issue_type", "name") ??
    extractString(issueObj, "issuetype", "name") ??
    extractString(fields, "issuetype", "name") ??
    extractString(issueObj, "issue_type");
  const updatedAt =
    extractString(issueObj, "updated") ?? extractString(fields, "updated");

  const children: RemoteIssue[] = [];
  const epicSummary = issueObj.epic_summary as Record<string, unknown> | undefined;
  const childList =
    (Array.isArray(epicSummary?.children) ? epicSummary.children : null) ??
    (Array.isArray(issueObj.subtasks) ? issueObj.subtasks : null) ??
    (Array.isArray(fields.subtasks) ? fields.subtasks : null);
  if (childList) {
    for (const item of childList) {
      if (item && typeof item === "object") {
        const childRec = item as Record<string, unknown>;
        const childId = extractString(childRec, "key");
        if (childId) {
          children.push(mapJiraIssue(childRec, childId));
        }
      }
    }
  }

  return {
    id,
    provider: "jira",
    title,
    status,
    statusCategory: classifyStatusCategory(status),
    url,
    description,
    assignee,
    issueType,
    children: children.length > 0 ? children : undefined,
    updatedAt,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Jira adapter that delegates to Pi's registered MCP Atlassian tools via `ctx.executeTool()`
 * so zero separate credentials or HTTP clients are required.
 */
export class JiraMcpAdapter implements IssueTrackerAdapter {
  readonly id = "jira";
  readonly label = "Jira (MCP Atlassian bridge)";

  canHandle(issueId: string, config?: TrackerConfig): boolean {
    if (config?.provider === "jira") return true;
    return JIRA_KEY_RE.test(issueId);
  }

  async isAvailable(runtime: TrackerRuntime): Promise<boolean> {
    return Boolean(runtime.callTool && findTool(runtime, "jira_get_issue"));
  }

  async getIssue(
    issueId: string,
    _config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue> {
    const toolName = findTool(runtime, "jira_get_issue");
    if (!runtime.callTool || !toolName) {
      throw new Error(
        "Jira MCP bridge requires `mcp-atlassian` tools inside a tool execution context. Ask the agent to run `workstream({ action: \"pull\" })` or run `/ws pull` when idle.",
      );
    }
    const res = await runtime.callTool(
      toolName,
      {
        issue_key: issueId,
        include: "epic_summary",
        epic_summary_children: true,
        comment_limit: 0,
      },
      runtime.signal,
    );
    if (res.isError) {
      throw new Error(`Jira get_issue(${issueId}) failed: ${res.text}`);
    }
    const payload = parseJsonPayload(res);
    return mapJiraIssue(payload, issueId);
  }

  async getChildren(
    parentId: string,
    _config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue[]> {
    const searchTool = findTool(runtime, "jira_search");
    if (!runtime.callTool || !searchTool) return [];
    const safeKey = parentId.replace(/[^A-Za-z0-9_-]/g, "");
    const res = await runtime.callTool(
      searchTool,
      {
        jql: `parent = ${safeKey} OR "Epic Link" = ${safeKey}`,
        fields: "summary,status,assignee,issuetype,updated",
        limit: 50,
      },
      runtime.signal,
    );
    if (res.isError) return [];
    const payload = parseJsonPayload(res);
    const list = Array.isArray(payload.issues) ? payload.issues : [];
    const mapped: RemoteIssue[] = [];
    for (const item of list) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const key = extractString(rec, "key");
        if (key) mapped.push(mapJiraIssue(rec, key));
      }
    }
    return mapped;
  }

  async createIssue(
    input: CreateRemoteIssueInput,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue> {
    const toolName = findTool(runtime, "jira_create_issue");
    if (!runtime.callTool || !toolName) {
      throw new Error("Jira MCP tool `jira_create_issue` is not available in this context.");
    }
    const projectKey =
      input.project ??
      config?.project ??
      (config?.parent?.includes("-") ? config.parent.split("-")[0] : undefined);
    if (!projectKey) {
      throw new Error("Jira project key is required (pass `project` or configure `tracker.project` in context.md)");
    }
    const additionalFields: Record<string, unknown> = {};
    if (input.labels && input.labels.length > 0) {
      additionalFields.labels = input.labels;
    }
    const parentId = input.parentId ?? config?.parent;
    const args: Record<string, unknown> = {
      project_key: projectKey,
      summary: input.title,
      issue_type: input.issueType ?? "Task",
      description: input.description ?? "",
    };
    if (Object.keys(additionalFields).length > 0) {
      args.additional_fields = JSON.stringify(additionalFields);
    }

    const res = await runtime.callTool(toolName, args, runtime.signal);
    if (res.isError) {
      throw new Error(`Jira create_issue failed: ${res.text}`);
    }
    const payload = parseJsonPayload(res);
    const created = mapJiraIssue(payload, `${projectKey}-?`);

    if (parentId && created.id && JIRA_KEY_RE.test(created.id)) {
      const linkTool = findTool(runtime, "jira_link_to_epic");
      if (linkTool) {
        await runtime.callTool(
          linkTool,
          { issue_key: created.id, epic_key: parentId },
          runtime.signal,
        );
      }
    }

    return created;
  }

  async postComment(
    issueId: string,
    body: string,
    _config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ url?: string; message: string }> {
    const toolName = findTool(runtime, "jira_add_comment");
    if (!runtime.callTool || !toolName) {
      throw new Error("Jira MCP tool `jira_add_comment` is not available in this context.");
    }
    const res = await runtime.callTool(
      toolName,
      { issue_key: issueId, body },
      runtime.signal,
    );
    if (res.isError) {
      throw new Error(`Jira add_comment(${issueId}) failed: ${res.text}`);
    }
    return { message: `Comment posted to Jira ${issueId}` };
  }

  async transitionIssue(
    issueId: string,
    targetStatus: string,
    _config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ status: string }> {
    const toolName = findTool(runtime, "jira_transition_issue");
    if (!runtime.callTool || !toolName) {
      throw new Error("Jira MCP tool `jira_transition_issue` is not available in this context.");
    }
    const res = await runtime.callTool(
      toolName,
      { issue_key: issueId, transition_id: targetStatus },
      runtime.signal,
    );
    if (res.isError) {
      throw new Error(`Jira transition_issue(${issueId}) failed: ${res.text}`);
    }
    return { status: targetStatus };
  }
}
