import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

type UserDialogs = Pick<ExtensionUIContext, "select" | "confirm" | "input" | "editor" | "custom">;

/**
 * Wraps the `ctx.ui` calls that wait for the user so herdr shows the session as blocked meanwhile.
 *
 * Pi reports open dialogs itself, but only as OSC 7501, which herdr releases up to 0.9.5 don't read.
 * herdr's pi integration listens for `herdr:blocked` on `pi.events` instead and counts active/inactive
 * pairs, so every `active: true` must be followed by exactly one `active: false`.
 */
export function userDialogs(pi: Pick<ExtensionAPI, "events">, ui: UserDialogs): UserDialogs {
  const whileBlocked = async <T>(title: string, open: () => Promise<T>): Promise<T> => {
    pi.events.emit("herdr:blocked", { active: true, label: title.split(/\r?\n/, 1)[0] });
    try {
      return await open();
    } finally {
      pi.events.emit("herdr:blocked", { active: false });
    }
  };

  return {
    select: (title, options, opts) => whileBlocked(title, () => ui.select(title, options, opts)),
    confirm: (title, message, opts) => whileBlocked(title, () => ui.confirm(title, message, opts)),
    input: (title, placeholder, opts) => whileBlocked(title, () => ui.input(title, placeholder, opts)),
    editor: (title, prefill) => whileBlocked(title, () => ui.editor(title, prefill)),
    custom: (factory, options) =>
      options?.blocked
        ? whileBlocked(options.blocked.message, () => ui.custom(factory, options))
        : ui.custom(factory, options),
  };
}
