import type { NotifyEvent } from "../core/config.ts";
import type { StatusCard } from "../core/status/cards.ts";
import type { Notification } from "../launch/notify.ts";

/** Skips what resolves itself, such as a run that continues when a subagent reports back. */
const DELAY_MS = 3000;
/** Without focus events, someone who typed this recently is taken to be still there. */
const PRESENT_MS = 30_000;

const FOCUS_EVENT = /\x1b\[([IO])/g;
/** What terminals send on their own: answers to queries. */
const TERMINAL_REPLY = /^\x1b(?:\[\?|[\]P_])/;

type CardState = Pick<StatusCard, "status" | "waitingFor" | "error" | "activity" | "finishedAt" | "workstream">;

interface Need extends Notification {
  event: NotifyEvent;
  /** Differs between two needs of the same kind. */
  id: string;
}

function describeNeed(card: CardState): Need | undefined {
  const { workstream, activity = "" } = card;
  if (card.status === "attention") {
    const body = card.waitingFor?.title?.split("\n", 1)[0] || "Waiting for your answer";
    return { event: "attention", id: `attention ${card.waitingFor?.since}`, title: `${workstream} needs you`, body };
  }
  if (card.status === "error") {
    return { event: "error", id: `error ${card.error}`, title: `${workstream} failed`, body: card.error ?? activity };
  }
  if (card.status === "idle" && card.finishedAt !== undefined) {
    return { event: "finished", id: `finished ${card.finishedAt}`, title: `${workstream} finished`, body: activity };
  }
  return undefined;
}

export interface SessionNotifierOptions {
  events: ReadonlySet<NotifyEvent>;
  show: (notification: Notification) => void;
}

/** Notifies the user when this session needs them and they are not at its terminal. */
export class SessionNotifier {
  private readonly options: SessionNotifierOptions;
  private needId: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** Undefined until the terminal reports a change of focus, which not every one does. */
  private isFocused: boolean | undefined;
  private lastInputAt = 0;

  constructor(options: SessionNotifierOptions) {
    this.options = options;
  }

  /** Call with what the terminal sends, before Pi filters it. */
  handleInput(data: string): void {
    const focus = [...data.matchAll(FOCUS_EVENT)].at(-1)?.[1];
    if (focus) this.isFocused = focus === "I";
    if (focus !== "O" && !TERMINAL_REPLY.test(data)) this.lastInputAt = Date.now();
  }

  /** Call with every change of the session's status card, or undefined if it has none. */
  update(card: CardState | undefined): void {
    const need = card && describeNeed(card);
    if (need?.id === this.needId) return;
    this.needId = need?.id;
    clearTimeout(this.timer);
    if (!need || !this.options.events.has(need.event)) return;
    const since = Date.now();
    this.timer = setTimeout(() => {
      if (!this.isUserPresent(since)) this.options.show(need);
    }, DELAY_MS);
    this.timer.unref();
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private isUserPresent(since: number): boolean {
    if (this.lastInputAt >= since) return true;
    return this.isFocused ?? Date.now() - this.lastInputAt < PRESENT_MS;
  }
}
