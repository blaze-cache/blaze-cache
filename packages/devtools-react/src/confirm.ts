/**
 * The confirmation boundary for destructive panel actions.
 *
 * Kept as a function parameter rather than a bare `window.confirm()` so a test (or a host
 * app with its own dialog) can supply a different policy. A server render never confirms
 * anything — there is no window, and no action can be clicked there anyway.
 */
export type ConfirmFunction = (message: string) => boolean;

const browserConfirm: ConfirmFunction = (message) =>
  typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm(message)
    : true;

/**
 * Runs `action` only when the confirmation passes.
 *
 * `action` may be synchronous or async; rejected promises are returned to the caller so
 * the panel can surface the error. There is no try/catch here: a mutation's failure is
 * the caller's information to display, not something to swallow.
 */
export function withConfirmation(
  message: string | undefined,
  action: () => void | Promise<void>,
  confirm: ConfirmFunction = browserConfirm,
): void | Promise<void> {
  if (message !== undefined && !confirm(message)) return;
  return action();
}
