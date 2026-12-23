export type WorkstreamDirectoryState = "active" | "completed";

export type WorkstreamLifecycle =
  | "active"
  | "queued"
  | "blocked"
  | "ready-to-archive"
  | "completed";

export type PhaseStatus = "completed" | "in_progress" | "pending" | "blocked";

export type SchemaVersion = "workstream/v1" | "legacy";

export type TrackerProviderId = "github" | "gitlab" | "jira" | "linear" | "auto" | (string & {});

export interface TrackerConfig {
  provider: TrackerProviderId;
  project?: string;
  parent?: string;
  url?: string;
}

export type IssueLinkRole = "epic" | "tracks" | "blocks" | "related" | "child";

export interface IssueLink {
  id: string;
  role?: IssueLinkRole;
  url?: string;
  title?: string;
}

export interface RemoteIssue {
  id: string;
  provider: string;
  title: string;
  status: string;
  statusCategory: "todo" | "in_progress" | "done" | "unknown";
  url?: string;
  description?: string;
  assignee?: string;
  issueType?: string;
  parentId?: string;
  children?: RemoteIssue[];
  updatedAt?: string;
  fetchedAt: string;
}

export interface TrackerDrift {
  issueId: string;
  kind:
    | "remote_done_local_open"
    | "local_done_remote_open"
    | "missing_local_child"
    | "remote_blocked"
    | "status_mismatch";
  localTask?: {
    phaseId: string;
    taskId?: string;
    text: string;
    lineNumber: number;
    checked: boolean;
  };
  remoteIssue: RemoteIssue;
  summary: string;
}

export interface WorkstreamTask {
  id?: string;
  text: string;
  checked: boolean;
  lineNumber: number;
  phaseIndex: number;
  issueKeys: string[];
}

export interface WorkstreamPhase {
  id: string;
  numberLabel: string;
  title: string;
  status: PhaseStatus;
  statusText?: string;
  goal?: string;
  exitGate?: string;
  tasks: WorkstreamTask[];
  doneCount: number;
  totalCount: number;
  headingLine?: number;
  source: "section" | "table";
}

export interface StatusEntry {
  date: string;
  title: string;
  body: string;
  nextStep?: string;
  completed?: string;
  verified?: string;
  blockers?: string;
}

export interface DriftIssue {
  code: string;
  severity: "error" | "warning" | "info";
  file: string;
  message: string;
  fixable?: boolean;
}

export interface WorkstreamFiles {
  dir: string;
  contextPath: string;
  planPath: string;
  statusPath: string;
  handoffPath: string;
  recordsDir: string;
  recordsReadmePath: string;
  hasContext: boolean;
  hasPlan: boolean;
  hasStatus: boolean;
  hasHandoff: boolean;
  hasRecords: boolean;
}

export interface WorkstreamProgress {
  doneTasks: number;
  totalTasks: number;
  completedPhases: number;
  totalPhases: number;
  percent: number;
  currentPhase?: WorkstreamPhase;
}

export interface Workstream {
  slug: string;
  title: string;
  dirState: WorkstreamDirectoryState;
  lifecycle: WorkstreamLifecycle;
  schemaVersion: SchemaVersion;
  created?: string;
  updated?: string;
  contextUpdated?: string;
  planUpdated?: string;
  handoffUpdated?: string;
  contextStatusText?: string;
  planStatusText?: string;
  handoffStatusText?: string;
  currentPhaseLabel?: string;
  goalSummary?: string;
  nextAction?: string;
  repos: string[];
  tracker?: TrackerConfig;
  links: IssueLink[];
  inlineIssueKeys: string[];
  phases: WorkstreamPhase[];
  progress: WorkstreamProgress;
  recentStatusEntries: StatusEntry[];
  latestStatus?: StatusEntry;
  indexedInActiveReadme: boolean;
  drift: DriftIssue[];
  files: WorkstreamFiles;
  root: string;
}

export interface WorkstreamsProjectConfig {
  /** The folder the root was found from. Pi sessions for its workstreams start here. */
  projectDir: string;
  root: string;
  activeDir: string;
  completedDir: string;
  indexFile: string;
  templatesDir?: string;
  tracker?: TrackerConfig;
  widgetPlacement: "belowEditor" | "aboveEditor";
  autoInjectContext: boolean;
}

export type FileMutationRunner = <T>(filePath: string, fn: () => Promise<T>) => Promise<T>;
