export type SessionManagerKind = "tmux" | "herdr" | "rex";

export interface Target {
  manager: SessionManagerKind;
  /** The tmux window id, herdr tab id, or Rex window id. */
  id: string;
  /** Name of the tmux session, herdr workspace, or Rex session that holds it. */
  session: string;
  /** Without it, the active pane is shown. */
  pane?: string;
}

/** A window or tab opened by `open`. */
export interface ManagedWindow extends Target {
  root: string;
  slug: string;
  /** Its command failed, and the window only stays open to show the error. */
  dead: boolean;
}

export interface OpenWindowInput {
  cwd: string;
  /** For a new session or workspace, if the project has none. */
  sessionName: string;
  root: string;
  slug: string;
  /** Path of a shell script to run. It deletes itself when it starts. */
  script: string;
}

export interface SessionManager {
  readonly kind: SessionManagerKind;
  listWindows(): ManagedWindow[];
  /** Runs a script in a new background window, next to the project's other windows. */
  open(input: OpenWindowInput): ManagedWindow;
  /** The output of a window whose command failed, or null while it runs. */
  readFailure(window: ManagedWindow): string | null;
  close(window: ManagedWindow): void;
  /** Runs a script in a new pane at the left of the target's pane. Without `focus`, the focus stays where it is. */
  openBeside(target: Target, script: string, options: { columns: number; focus: boolean }): void;
  /** Undefined if the pane is gone. */
  getPane(id: string): Target | undefined;
  /** The pane that one of these processes was started in. */
  findPane(pids: number[]): Target | undefined;
  /** Shows the target in the client that this process runs in. */
  switchTo(target: Target): void;
  /** Shows the target in this terminal, and returns when the user detaches from it. */
  attach(target: Target): void;
}
