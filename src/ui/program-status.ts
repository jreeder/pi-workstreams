import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";

const CAPTURE_WIDGET_KEY = "workstreams-terminal";

/**
 * Terminals such as Rex, and herdr after 0.9.5, show the state that Pi reports
 * with OSC 7501. Pi knows nothing of subagents and reports `done` when its own
 * run ends, so this turns `done` and `idle` into `working` while they run.
 * `blocked` and `error` pass unchanged, because the user has to see them.
 *
 * Extensions can't set the status, so this replaces the method on Pi's terminal
 * object. That way Pi still decides when to report, and the status it last
 * reported can be restored.
 */
export class SubagentProgramStatus {
  private terminal: Terminal | undefined;
  private reported: ProgramStatus = { state: "idle", app: "pi" };
  private running = false;

  attach(ui: ExtensionUIContext): void {
    if (this.terminal) return;
    // Only a widget's factory gets the terminal. It is called at once, and nothing is drawn.
    ui.setWidget(CAPTURE_WIDGET_KEY, (tui) => {
      this.terminal = tui.terminal;
      return { render: () => [], invalidate: () => {} };
    });
    ui.setWidget(CAPTURE_WIDGET_KEY, undefined);
    // Missing in older versions of Pi
    const terminal = this.terminal as Terminal | undefined;
    if (typeof terminal?.setProgramStatus !== "function") return;
    terminal.setProgramStatus = (status) => {
      this.reported = status;
      this.send();
    };
  }

  setSubagentsRunning(running: boolean): void {
    if (running === this.running) return;
    this.running = running;
    if (this.reported.state === "done" || this.reported.state === "idle") this.send();
  }

  dispose(): void {
    this.setSubagentsRunning(false);
    // Uncovers the terminal's own method
    if (this.terminal) delete (this.terminal as Partial<Terminal>).setProgramStatus;
    this.terminal = undefined;
  }

  private send(): void {
    if (!this.terminal) return;
    const resting = this.reported.state === "done" || this.reported.state === "idle";
    const status: ProgramStatus =
      this.running && resting ? { ...this.reported, state: "working", message: "Subagents running" } : this.reported;
    const original = Object.getPrototypeOf(this.terminal).setProgramStatus as Terminal["setProgramStatus"] | undefined;
    original?.call(this.terminal, status);
  }
}
