import type { RemoteIssue, TrackerConfig } from "../schema/model.ts";
import {
  classifyStatusCategory,
  type CreateRemoteIssueInput,
  type IssueTrackerAdapter,
  type TrackerRuntime,
} from "./types.ts";

interface GhIssueJson {
  number: number;
  title: string;
  state: string;
  url?: string;
  body?: string;
  assignees?: Array<{ login?: string; name?: string }>;
  updatedAt?: string;
}

function parseGithubRef(issueId: string, config?: TrackerConfig): { repo?: string; number: string } | null {
  const full = issueId.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/);
  if (full?.[1] && full[2]) {
    return { repo: full[1], number: full[2] };
  }
  const short = issueId.match(/^#?(\d+)$/);
  if (short?.[1]) {
    return { repo: config?.project, number: short[1] };
  }
  return null;
}

function normalizeGithubId(num: number, repo?: string): string {
  return repo ? `${repo}#${num}` : `#${num}`;
}

export class GitHubCliAdapter implements IssueTrackerAdapter {
  readonly id = "github";
  readonly label = "GitHub (gh CLI)";

  canHandle(issueId: string, config?: TrackerConfig): boolean {
    if (config?.provider === "github") return true;
    return /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+$/.test(issueId);
  }

  async isAvailable(runtime: TrackerRuntime): Promise<boolean> {
    try {
      const res = await runtime.exec("gh", ["--version"], {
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
    const ref = parseGithubRef(issueId, config);
    if (!ref) {
      throw new Error(`Invalid GitHub issue reference: "${issueId}" (expected #123 or owner/repo#123)`);
    }
    const args = [
      "issue",
      "view",
      ref.number,
      "--json",
      "number,title,state,url,body,assignees,updatedAt",
    ];
    if (ref.repo) args.push("--repo", ref.repo);
    const res = await runtime.exec("gh", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 15000,
    });
    if (res.code !== 0) {
      throw new Error(`gh issue view failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const parsed = JSON.parse(res.stdout) as GhIssueJson;
    const status = parsed.state ?? "OPEN";
    return {
      id: normalizeGithubId(parsed.number, ref.repo),
      provider: this.id,
      title: parsed.title,
      status,
      statusCategory: classifyStatusCategory(status),
      url: parsed.url,
      description: parsed.body,
      assignee: parsed.assignees?.[0]?.login ?? parsed.assignees?.[0]?.name,
      updatedAt: parsed.updatedAt,
      fetchedAt: new Date().toISOString(),
    };
  }

  async createIssue(
    input: CreateRemoteIssueInput,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<RemoteIssue> {
    const repo = input.project ?? config?.project;
    const args = ["issue", "create", "--title", input.title, "--body", input.description ?? ""];
    if (repo) args.push("--repo", repo);
    if (input.labels && input.labels.length > 0) {
      for (const label of input.labels) {
        args.push("--label", label);
      }
    }
    const res = await runtime.exec("gh", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 20000,
    });
    if (res.code !== 0) {
      throw new Error(`gh issue create failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const url = res.stdout.trim().split("\n").at(-1)?.trim();
    const numMatch = url?.match(/\/issues\/(\d+)\b/);
    const num = numMatch?.[1] ? Number(numMatch[1]) : 0;
    const id = num > 0 ? normalizeGithubId(num, repo) : url ?? input.title;
    return {
      id,
      provider: this.id,
      title: input.title,
      status: "OPEN",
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
    const ref = parseGithubRef(issueId, config);
    if (!ref) {
      throw new Error(`Invalid GitHub issue reference: "${issueId}"`);
    }
    const args = ["issue", "comment", ref.number, "--body", body];
    if (ref.repo) args.push("--repo", ref.repo);
    const res = await runtime.exec("gh", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 15000,
    });
    if (res.code !== 0) {
      throw new Error(`gh issue comment failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const url = res.stdout.trim().split("\n").at(-1)?.trim();
    return { url, message: `Comment posted to GitHub ${issueId}` };
  }

  async transitionIssue(
    issueId: string,
    targetStatus: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ status: string }> {
    const ref = parseGithubRef(issueId, config);
    if (!ref) {
      throw new Error(`Invalid GitHub issue reference: "${issueId}"`);
    }
    const category = classifyStatusCategory(targetStatus);
    const verb = category === "done" ? "close" : "reopen";
    const args = ["issue", verb, ref.number];
    if (ref.repo) args.push("--repo", ref.repo);
    const res = await runtime.exec("gh", args, {
      cwd: runtime.cwd,
      signal: runtime.signal,
      timeout: 15000,
    });
    if (res.code !== 0) {
      throw new Error(`gh issue ${verb} failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return { status: verb === "close" ? "CLOSED" : "OPEN" };
  }
}
