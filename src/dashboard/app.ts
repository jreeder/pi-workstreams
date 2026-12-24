import { listProjects } from "../core/projects.ts";
import { listWorkstreams } from "../core/schema/parser.ts";
import { StatusCardStore } from "../core/status/cards.ts";
import { sendPrompt } from "../core/status/prompts.ts";
import { startInBackground } from "../launch/start.ts";
import { openSidePane, registerSidePane } from "../launch/side-pane.ts";
import { attachWindow, findPaneOfProcess, listWorkstreamWindows, managerOf, switchToWindow, type Target } from "../mux/index.ts";
import { buildDashboard, filterRows, hideStopped, type DashboardModel, type DashboardRow, type ProjectWorkstreams } from "./model.ts";
import { plainText } from "./text.ts";
import { renderDashboard, selectableRows } from "./view.ts";

const REFRESH_MS = 1000;
/** Reading every workstream's documents costs more than reading status cards, and they change less often. */
const DOCS_REFRESH_MS = 5000;

const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l\x1b[?7l"; // Alternate screen, no cursor, cut off long lines
const LEAVE_SCREEN = "\x1b[?7h\x1b[?25h\x1b[?1049l";

function errorText(err: unknown): string {
  return plainText(err instanceof Error ? err.message : String(err));
}

export interface DashboardOptions {
  /** Quit after going to a session. For a dashboard opened from Pi, whose pane should show Pi again. */
  once: boolean;
  /** Draw the narrow list, and show sessions next to it. */
  side: boolean;
  /** Key of the row to start on. */
  selected?: string;
  filter?: string;
}

/** Text being typed in the last line. */
interface TextInput {
  label: string;
  text: string;
  onChange?: (text: string) => void;
  onSubmit?: (text: string) => void;
  onCancel?: () => void;
}

class Dashboard {
  private readonly cards = new StatusCardStore();
  private projects: ProjectWorkstreams[] = [];
  private projectsReadAt = 0;
  private allRows: DashboardModel = { waiting: [], projects: [] };
  /** The rows on screen. */
  private model: DashboardModel = this.allRows;
  private selectedKey: string | undefined;
  private showDetails = false;
  private showStopped = false;
  private filter: string;
  /** Key of the session that the user went to last. */
  private lastShown: string | undefined;
  private message = "";
  private input: TextInput | undefined;
  private timer: NodeJS.Timeout | undefined;
  private finish: () => void = () => {};
  private onScreen = false;
  private readonly options: DashboardOptions;

  constructor(options: DashboardOptions) {
    this.options = options;
    this.selectedKey = options.selected;
    this.lastShown = options.selected;
    this.filter = options.filter ?? "";
  }

  async run(): Promise<void> {
    const onInput = (chunk: string) => this.handleInput(chunk);
    const onResize = () => this.render();
    const onSignal = () => this.finish();
    const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onInput);
    process.stdout.on("resize", onResize);
    for (const signal of signals) process.on(signal, onSignal);
    this.enter();
    try {
      await new Promise<void>((resolve, reject) => {
        this.finish = resolve;
        const tick = () => {
          try {
            this.refresh();
          } catch (err) {
            reject(err);
          }
        };
        this.timer = setInterval(tick, REFRESH_MS);
        tick();
      });
    } finally {
      clearInterval(this.timer);
      this.leave();
      process.stdin.off("data", onInput);
      process.stdin.pause();
      process.stdout.off("resize", onResize);
      for (const signal of signals) process.off(signal, onSignal);
    }
  }

  private enter(): void {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write(ENTER_SCREEN);
    this.onScreen = true;
  }

  private leave(): void {
    this.onScreen = false;
    process.stdin.setRawMode(false);
    process.stdout.write(LEAVE_SCREEN);
  }

  private refresh(): void {
    if (Date.now() - this.projectsReadAt >= DOCS_REFRESH_MS) {
      this.projects = listProjects().map((config) => ({
        config,
        workstreams: listWorkstreams(config, { includeCompleted: false }),
      }));
      this.projectsReadAt = Date.now();
    }
    this.allRows = buildDashboard(this.projects, this.cards.list(), listWorkstreamWindows());
    this.updateRows();
    this.render();
  }

  private updateRows(): void {
    if (this.filter.trim()) this.model = filterRows(this.allRows, this.filter);
    else this.model = this.showStopped ? this.allRows : hideStopped(this.allRows);
    const rows = this.rows();
    if (!rows.some((r) => r.key === this.selectedKey)) {
      this.selectedKey = rows[0]?.key;
      this.showDetails = false; // They were about another row
    }
  }

  private rows(): DashboardRow[] {
    return selectableRows(this.model, { narrow: this.options.side, width: process.stdout.columns });
  }

  private renderFooter(): string | undefined {
    if (!this.input) return this.message || undefined;
    const { label, text } = this.input;
    // Keep the end of a long prompt in view, because that is where the user types.
    const room = Math.max(1, process.stdout.columns - label.length - 1);
    return `${label}${[...text].slice(-room).join("")}█`;
  }

  private render(): void {
    if (!this.onScreen) return; // A start can finish after the user quit
    const lines = renderDashboard(this.model, {
      selectedKey: this.selectedKey,
      details: this.showDetails,
      footer: this.renderFooter(),
      filter: plainText(this.filter),
      now: Date.now(),
      narrow: this.options.side,
      width: process.stdout.columns,
      height: process.stdout.rows,
    });
    // Clear before each line: after a full one, the cursor is still on its last character.
    process.stdout.write(`\x1b[H${lines.map((line) => `\x1b[K${line}`).join("\r\n")}`);
  }

  private handleInput(chunk: string): void {
    let rest = chunk;
    while (rest && !this.input) {
      const [key] = /^(?:\x1b\[[0-9;]*[A-Za-z]|\x1bO[A-Z]|[^])/u.exec(rest)!;
      rest = rest.slice(key.length);
      this.handleKey(key);
    }
    if (rest && this.input) this.handleTextInput(this.input, rest);
    this.render();
  }

  private handleTextInput(input: TextInput, chunk: string): void {
    if (chunk === "\x1b" || chunk === "\x03") {
      this.input = undefined;
      input.onCancel?.();
      return;
    }
    if (chunk === "\r") {
      this.input = undefined;
      input.onSubmit?.(input.text);
      return;
    }
    if (chunk === "\x7f" || chunk === "\b") {
      input.text = [...input.text].slice(0, -1).join("");
    } else if (!chunk.startsWith("\x1b")) {
      // A paste arrives as one chunk, and its line breaks must not submit it.
      input.text += chunk.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
    }
    input.onChange?.(input.text);
  }

  private handleKey(key: string): void {
    this.message = "";
    const rows = this.rows();
    const index = rows.findIndex((r) => r.key === this.selectedKey);
    const row = rows[index];
    if (key === "q" || key === "\x03") this.finish();
    else if (key === "\x1b[A" || key === "\x1bOA" || key === "k") this.selectedKey = rows[Math.max(0, index - 1)]?.key;
    else if (key === "\x1b[B" || key === "\x1bOB" || key === "j") {
      this.selectedKey = rows[Math.min(rows.length - 1, index + 1)]?.key;
    } else if (key === " ") this.showDetails = !this.showDetails && row !== undefined;
    else if (key === "\x1b") {
      if (this.showDetails) this.showDetails = false;
      else this.setFilter("");
    } else if (key === "/") this.askForFilter();
    else if (key === "n") this.goToNextWaiting();
    else if (key === "s" && !this.filter) {
      this.showStopped = !this.showStopped;
      this.updateRows();
    } else if (key === "\r" && row) this.goTo(row);
    else if (key === "o" && row) {
      if (row.pid !== undefined || row.state === "starting") this.message = `${row.slug} is already running. Press Enter to go to it.`;
      else this.askForTask(row);
    } else if (key === "p" && row) this.askForPrompt(row);
  }

  private setFilter(filter: string): void {
    this.filter = filter;
    this.updateRows();
  }

  private askForFilter(): void {
    this.input = {
      label: this.options.side ? "Filter: " : "Filter by name, project or state (Esc clears): ",
      text: this.filter,
      onChange: (text) => this.setFilter(text),
      onSubmit: (text) => this.setFilter(text.trim()),
      onCancel: () => this.setFilter(""),
    };
  }

  private askForTask(row: DashboardRow): void {
    this.input = {
      label: this.options.side ? "Task: " : `Task for ${plainText(row.slug)} (optional, Esc cancels): `,
      text: "",
      onSubmit: (text) => void this.start(row, text.trim() || undefined),
    };
  }

  private askForPrompt(row: DashboardRow): void {
    if (row.pid === undefined || !row.card) {
      this.message =
        row.state === "starting" ? `${row.slug} is still starting.` : `${row.slug} has no session. Press o to start one with a task.`;
      return;
    }
    if (row.state === "attention") {
      this.message = `${row.slug} is waiting for an answer. Press Enter to go to it.`;
      return;
    }
    this.input = {
      label: this.options.side ? "Prompt: " : `Prompt for ${plainText(row.slug)} (Esc cancels): `,
      text: "",
      onSubmit: (text) => {
        if (text.trim()) void this.send(row, text.trim());
      },
    };
  }

  private async send(row: DashboardRow, text: string): Promise<void> {
    this.message = `Sending to ${row.slug}…`;
    try {
      const working = this.cards.list().find((c) => c.id === row.key)?.status === "working";
      if (!(await sendPrompt(row.key, text))) {
        this.message = `Not sent: ${row.slug} didn't respond. It may be compacting, or need a restart after an update.`;
      } else {
        this.message = working ? `Sent to ${row.slug}. It follows when the current run ends.` : `Sent to ${row.slug}.`;
        this.cards.markSeen(row.key);
      }
    } catch (err) {
      this.message = errorText(err);
    }
    this.render();
  }

  /** The one after the last session shown, so that pressing the key again goes through all of them. */
  private goToNextWaiting(): void {
    const { waiting } = this.model;
    // Opened from Pi, the dashboard hides the session that the user comes from.
    const own = this.options.once ? waiting.find((r) => r.pid === process.ppid)?.key : undefined;
    const last = waiting.findIndex((r) => r.key === (this.lastShown ?? own));
    const next = waiting[(last + 1) % waiting.length];
    if (!next) {
      this.message = this.filter ? "Nothing in this filter needs you." : "Nothing needs you.";
      return;
    }
    this.selectedKey = next.key;
    this.goTo(next);
  }

  private goTo(row: DashboardRow): void {
    this.lastShown = row.key;
    try {
      const target = row.window ?? (row.pid === undefined ? undefined : findPaneOfProcess(row.pid));
      if (this.options.once && row.pid === process.ppid) this.finish(); // The Pi session underneath
      else if (target) this.show(target, row);
      else if (row.pid === undefined) this.message = `${row.slug} has no session. Press o to start one.`;
      else this.message = `${row.slug} runs outside tmux, herdr and Rex (pid ${row.pid}), so it can't be shown from here.`;
      if (row.state === "finished" && !this.message) this.cards.markSeen(row.key);
    } catch (err) {
      this.message = errorText(err);
    }
  }

  private show(target: Target, row: DashboardRow): void {
    const own = this.options.side ? findPaneOfProcess(process.pid) : undefined;
    if (own) return this.showBeside(target, own, row);
    if (switchToWindow(target)) {
      if (this.options.once) this.finish();
      return;
    }
    this.leave();
    try {
      attachWindow(target); // Blocks until the user detaches
    } finally {
      this.enter();
    }
  }

  /** Keeps the side pane next to the session that is shown. */
  private showBeside(target: Target, own: Target, row: DashboardRow): void {
    managerOf(target).switchTo(target);
    // In another session manager, the session appears in the pane that shows that one.
    if (own.manager !== target.manager || own.id === target.id) return;
    // A new side pane instead of moving this one, because Rex can't move a pane to another session.
    openSidePane(target, { selected: row.key, filter: this.filter });
    this.finish();
  }

  private async start(row: DashboardRow, task: string | undefined): Promise<void> {
    this.message = `Starting ${row.slug}…`;
    try {
      // The dashboard's own environment can belong to another project.
      this.message = await startInBackground({
        slug: row.slug,
        task,
        cwd: row.projectDir,
        loadFolderEnvironment: true,
      });
    } catch (err) {
      this.message = errorText(err);
    }
    this.render();
  }
}

/** Shows the workstreams and sessions of every project until the user quits, or with `once`, goes to a session. */
export async function runDashboard(options: DashboardOptions): Promise<void> {
  const unregister = options.side ? registerSidePane() : undefined;
  try {
    await new Dashboard(options).run();
  } finally {
    unregister?.();
  }
}
