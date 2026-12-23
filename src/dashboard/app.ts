import { listProjects } from "../core/projects.ts";
import { listWorkstreams } from "../core/schema/parser.ts";
import { StatusCardStore } from "../core/status/cards.ts";
import { startInBackground } from "../launch/start.ts";
import { attachWindow, findPaneOfProcess, listWorkstreamWindows, switchToWindow, type Target } from "../mux/index.ts";
import { buildDashboard, selectableRows, type DashboardModel, type DashboardRow, type ProjectWorkstreams } from "./model.ts";
import { plainText, renderDashboard } from "./view.ts";

const REFRESH_MS = 1000;
/** Reading every workstream's documents costs more than reading status cards, and they change less often. */
const DOCS_REFRESH_MS = 5000;
const HELP = "\x1b[90m↑/↓ select   ⏎ go to session   o start   q quit\x1b[0m";

const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l\x1b[?7l"; // Alternate screen, no cursor, cut off long lines
const LEAVE_SCREEN = "\x1b[?7h\x1b[?25h\x1b[?1049l";

function errorText(err: unknown): string {
  return plainText(err instanceof Error ? err.message : String(err));
}

class Dashboard {
  private readonly cards = new StatusCardStore();
  private projects: ProjectWorkstreams[] = [];
  private projectsReadAt = 0;
  private model: DashboardModel = { waiting: [], projects: [] };
  private selectedKey: string | undefined;
  private message = "";
  /** The task being typed for a session that is about to start. */
  private startInput: { row: DashboardRow; text: string } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private finish: () => void = () => {};
  private onScreen = false;
  /** Quit after going to a session. For a dashboard opened from Pi, whose pane should show Pi again. */
  private readonly once: boolean;

  constructor(options: { once: boolean }) {
    this.once = options.once;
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
    this.model = buildDashboard(this.projects, this.cards.list(), listWorkstreamWindows());
    const rows = selectableRows(this.model);
    if (!rows.some((r) => r.key === this.selectedKey)) this.selectedKey = rows[0]?.key;
    this.render();
  }

  private renderFooter(): string {
    if (!this.startInput) return this.message || HELP;
    const label = `Task for ${plainText(this.startInput.row.slug)} (optional, Esc cancels): `;
    // Keep the end of a long prompt in view, because that is where the user types.
    const room = Math.max(1, process.stdout.columns - label.length - 1);
    return `${label}${[...this.startInput.text].slice(-room).join("")}█`;
  }

  private render(): void {
    if (!this.onScreen) return; // A start can finish after the user quit
    const lines = renderDashboard(this.model, {
      selectedKey: this.selectedKey,
      footer: this.renderFooter(),
      now: Date.now(),
      height: process.stdout.rows,
    });
    process.stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}`);
  }

  private handleInput(chunk: string): void {
    if (this.startInput) this.handlePromptInput(this.startInput, chunk);
    else for (const key of chunk.match(/\x1b\[[0-9;]*[A-Za-z]|\x1bO[A-Z]|[^]/gu) ?? []) this.handleKey(key);
    this.render();
  }

  private handlePromptInput(input: { row: DashboardRow; text: string }, chunk: string): void {
    if (chunk === "\x1b" || chunk === "\x03") {
      this.startInput = undefined;
    } else if (chunk === "\r") {
      this.startInput = undefined;
      void this.start(input.row, input.text.trim() || undefined);
    } else if (chunk === "\x7f" || chunk === "\b") {
      input.text = [...input.text].slice(0, -1).join("");
    } else if (!chunk.startsWith("\x1b")) {
      // A paste arrives as one chunk, and its line breaks must not submit it.
      input.text += chunk.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
    }
  }

  private handleKey(key: string): void {
    this.message = "";
    const rows = selectableRows(this.model);
    const index = rows.findIndex((r) => r.key === this.selectedKey);
    const row = rows[index];
    if (key === "q" || key === "\x03") this.finish();
    else if (key === "\x1b[A" || key === "\x1bOA" || key === "k") this.selectedKey = rows[Math.max(0, index - 1)]?.key;
    else if (key === "\x1b[B" || key === "\x1bOB" || key === "j") {
      this.selectedKey = rows[Math.min(rows.length - 1, index + 1)]?.key;
    } else if (key === "\r" && row) this.goTo(row);
    else if (key === "o" && row) {
      if (row.pid !== undefined || row.state === "starting") this.message = `${row.slug} is already running. Press Enter to go to it.`;
      else this.startInput = { row, text: "" };
    }
  }

  private goTo(row: DashboardRow): void {
    if (this.once && row.pid === process.ppid) return this.finish(); // The Pi session underneath
    try {
      const target = row.window ?? (row.pid === undefined ? undefined : findPaneOfProcess(row.pid));
      if (target) this.show(target);
      else if (row.pid === undefined) this.message = `${row.slug} has no session. Press o to start one.`;
      else this.message = `${row.slug} runs outside tmux, herdr and Rex (pid ${row.pid}), so it can't be shown from here.`;
    } catch (err) {
      this.message = errorText(err);
    }
  }

  private show(target: Target): void {
    if (switchToWindow(target)) {
      if (this.once) this.finish();
      return;
    }
    this.leave();
    try {
      attachWindow(target); // Blocks until the user detaches
    } finally {
      this.enter();
    }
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
export async function runDashboard(options: { once: boolean }): Promise<void> {
  await new Dashboard(options).run();
}
