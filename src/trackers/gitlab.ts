import type { RemoteIssue, TrackerConfig } from "../schema/model.ts";
import {
  classifyStatusCategory,
  type CreateRemoteIssueInput,
  type IssueTrackerAdapter,
  type TrackerRuntime,
} from "./types.ts";

interface GlabIssueJson {
  iid: number;
  title: string;
  state: string;
  web_url?: string;
  description?: string;
  assignees?: Array<{ username?: string; name?: string }>;
  updated_at?: string;
}

function parseGitlabRef(issueId: string, config?: TrackerConfig): { repo?: string; iid: string } | null {
  const full = issueId.match(/^([A-Za-z0-9_./-]+)#(\d+)$/);
  if (full?.[1] && full[2]) {
    return { repo: full[1], iid: full[2] };
  }
  const short = issueId.match(/^#?(\d+)$/);
  if (short?.[1]) {
    return { repo: config?.project, iid: short[1] };
  }
  return null;
}

export class GitLabCliAdapter implements IssueTrackerAdapter {
  readonly id = "gitlab";
  readonly label = "GitLab (glab CLI)";

  canHandle(_issueId: string, config?: TrackerConfig): boolean {
    return config?.provider === "gitlab";
  }

  async isAvailable(runtime: TrackerRuntime): Promise<boolean> {
    try {
      const res = await runtime.exec("glab", ["--version"], {
        cwd: runtime.cwd,
        signal: runtime.signal,
        timeout: 3000,
      });
      return res.code === 0;
    } catch {
      return false;
    }
  }

  async getIssue(
    issueId: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue> {
    const ref = parseGitlabRef(issueId, config);
    if (!ref) {
      throw new Error(`Invalid GitLab issue reference: "${issueId}"`);
    }
    const args = ["issue", "view", ref.iid, "--output", "json"];
    if (ref.repo) args.push("-R", ref.repo);
    const res = await runtime.exec("glab", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 15000,
    });
    if (res.code !== 0) {
      throw new Error(`glab issue view failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const parsed = JSON.parse(res.stdout) as GlabIssueJson;
    const status = parsed.state ?? "opened";
    return {
      id: ref.repo ? `${ref.repo}#${parsed.iid}` : `#${parsed.iid}`,
      provider: this.id,
      title: parsed.title,
      status,
      statusCategory: classifyStatusCategory(status),
      url: parsed.web_url,
      description: parsed.description,
      assignee: parsed.assignees?.[0]?.username ?? parsed.assignees?.[0]?.name,
      updatedAt: parsed.updated_at,
      fetchedAt: new Date().toISOString(),
    };
  }

  async createIssue(
    input: CreateRemoteIssueInput,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue> {
    const repo = input.project ?? config?.project;
    const args = [
      "issue",
      "create",
      "--title",
      input.title,
      "--description",
      input.description ?? "",
      "--yes",
    ];
    if (repo) args.push("-R", repo);
    if (input.labels && input.labels.length > 0) {
      args.push("--label", input.labels.join(","));
    }
    const res = await runtime.exec("glab", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 20000,
    });
    if (res.code !== 0) {
      throw new Error(`glab issue create failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const url = res.stdout.trim().split("\n").find((l) => l.includes("http"))?.trim();
    const numMatch = url?.match(/\/issues\/(\d+)\b/);
    const iid = numMatch?.[1];
    let id = url ?? input.title;
    if (iid) {
      id = repo ? `${repo}#${iid}` : `#${iid}`;
    }
    return {
      id,
      provider: this.id,
      title: input.title,
      status: "opened",
      statusCategory: "todo",
      url,
      description: input.description,
      fetchedAt: new Date().toISOString(),
    };
  }

  async postComment(
    issueId: string,
    body: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ url?: string; message: string }> {
    const ref = parseGitlabRef(issueId, config);
    if (!ref) {
      throw new Error(`Invalid GitLab issue reference: "${issueId}"`);
    }
    const args = ["issue", "note", ref.iid, "--message", body];
    if (ref.repo) args.push("-R", ref.repo);
    const res = await runtime.exec("glab", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 15000,
    });
    if (res.code !== 0) {
      throw new Error(`glab issue note failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return { message: `Comment posted to GitLab ${issueId}` };
  }

  async transitionIssue(
    issueId: string,
    targetStatus: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ status: string }> {
    const ref = parseGitlabRef(issueId, config);
    if (!ref) {
      throw new Error(`Invalid GitLab issue reference: "${issueId}"`);
    }
    const category = classifyStatusCategory(targetStatus);
    const verb = category === "done" ? "close" : "reopen";
    const args = ["issue", verb, ref.iid];
    if (ref.repo) args.push("-R", ref.repo);
    const res = await runtime.exec("glab", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 15000,
    });
    if (res.code !== 0) {
      throw new Error(`glab issue ${verb} failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return { status: verb === "close" ? "closed" : "opened" };
  }
}
