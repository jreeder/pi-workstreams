import type { RemoteIssue, TrackerConfig, TrackerDrift, Workstream } from "../schema/model.ts";
import { TrackerCache } from "./cache.ts";
import { GitHubCliAdapter } from "./github.ts";
import { GitLabCliAdapter } from "./gitlab.ts";
import { JiraMcpAdapter } from "./mcp-bridge.ts";
import {
  collectWorkstreamIssueIds,
  computeTrackerDrift,
  type CreateRemoteIssueInput,
  type IssueTrackerAdapter,
  type TrackerRuntime,
} from "./types.ts";

export class TrackerRegistry {
  private readonly adapters = new Map<string, IssueTrackerAdapter>();
  readonly cache: TrackerCache;

  constructor(cache: TrackerCache = new TrackerCache()) {
    this.cache = cache;
    this.register(new GitHubCliAdapter());
    this.register(new GitLabCliAdapter());
    this.register(new JiraMcpAdapter());
  }

  register(adapter: IssueTrackerAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  listAdapters(): IssueTrackerAdapter[] {
    return [...this.adapters.values()];
  }

  getById(id: string): IssueTrackerAdapter | undefined {
    return this.adapters.get(id);
  }

  resolveAdapter(issueId: string, config?: TrackerConfig): IssueTrackerAdapter | null {
    if (config?.provider && config.provider !== "auto") {
      const explicit = this.adapters.get(config.provider);
      if (explicit) return explicit;
    }
    for (const adapter of this.adapters.values()) {
      if (adapter.canHandle(issueId, config)) return adapter;
    }
    return null;
  }

  async resolveAdapterForCreate(
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<IssueTrackerAdapter | null> {
    if (config?.provider && config.provider !== "auto") {
      return this.adapters.get(config.provider) ?? null;
    }
    for (const adapter of this.adapters.values()) {
      if (await adapter.isAvailable(runtime)) {
        return adapter;
      }
    }
    return null;
  }

  async pullWorkstreamIssues(
    ws: Workstream,
    runtime: TrackerRuntime,
  ): Promise<{
    fetched: RemoteIssue[];
    errors: Array<{ issueId: string; error: string }>;
    drift: TrackerDrift[];
  }> {
    const ids = collectWorkstreamIssueIds(ws);
    const fetched: RemoteIssue[] = [];
    const errors: Array<{ issueId: string; error: string }> = [];

    for (const issueId of ids) {
      const adapter = this.resolveAdapter(issueId, ws.tracker);
      if (!adapter) {
        errors.push({ issueId, error: `No tracker adapter matches '${issueId}'` });
        continue;
      }
      try {
        const issue = await adapter.getIssue(issueId, ws.tracker, runtime);
        if (
          ws.tracker?.parent === issueId &&
          (!issue.children || issue.children.length === 0) &&
          adapter.getChildren
        ) {
          const children = await adapter.getChildren(issueId, ws.tracker, runtime);
          if (children.length > 0) {
            issue.children = children;
          }
        }
        fetched.push(issue);
      } catch (err) {
        errors.push({
          issueId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (fetched.length > 0) {
      this.cache.setMany(ws.root, fetched);
    }

    const cached = this.cache.getAllForRoot(ws.root);
    const drift = computeTrackerDrift(ws, cached);
    return { fetched, errors, drift };
  }

  async fetchSingleIssue(
    issueId: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
    cacheRoot?: string,
  ): Promise<RemoteIssue> {
    const adapter = this.resolveAdapter(issueId, config);
    if (!adapter) {
      throw new Error(`No tracker adapter found for issue '${issueId}'`);
    }
    const issue = await adapter.getIssue(issueId, config, runtime);
    if ((!issue.children || issue.children.length === 0) && adapter.getChildren) {
      try {
        const children = await adapter.getChildren(issueId, config, runtime);
        if (children.length > 0) issue.children = children;
      } catch {
        // Non-fatal if issue is not a parent/epic
      }
    }
    if (cacheRoot) {
      this.cache.setMany(cacheRoot, [issue]);
    }
    return issue;
  }

  async createRemoteIssue(
    input: CreateRemoteIssueInput,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
    cacheRoot?: string,
  ): Promise<RemoteIssue> {
    const adapter = await this.resolveAdapterForCreate(config, runtime);
    if (!adapter) {
      throw new Error("No available issue tracker adapter found (configure tracker.provider or install gh/glab/MCP tracker).");
    }
    const created = await adapter.createIssue(input, config, runtime);
    if (cacheRoot) {
      this.cache.setMany(cacheRoot, [created]);
    }
    return created;
  }

  async postComment(
    issueId: string,
    body: string,
    config: TrackerConfig | undefined,
    runtime: TrackerRuntime,
  ): Promise<{ url?: string; message: string }> {
    const adapter = this.resolveAdapter(issueId, config);
    if (!adapter) {
      throw new Error(`No tracker adapter found for issue '${issueId}'`);
    }
    return adapter.postComment(issueId, body, config, runtime);
  }

  getCachedDrift(ws: Workstream): TrackerDrift[] {
    const cached = this.cache.getAllForRoot(ws.root);
    return computeTrackerDrift(ws, cached);
  }
}
