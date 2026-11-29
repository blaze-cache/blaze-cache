/**
 * The two small, pure gates that keep the panel out of production and out of text fields.
 *
 * Both are deliberately independent of React: `DevtoolsPanel` uses them to decide whether
 * to render at all, and the store uses the same answer to avoid attaching a listener the
 * app never asked for.
 */

/**
 * Resolves whether devtools may run. An explicit `enabled` always wins — that is the
 * escape hatch the roadmap calls `devtools: { enabled: true }` — otherwise a Vite
 * production build turns the panel off. Outside a bundler there is no `PROD` flag, so the
 * panel defaults on (a Node test or a plain page is not a production app).
 */
export function isDevtoolsEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const env = (import.meta as { env?: { PROD?: boolean } }).env;
  return env?.PROD !== true;
}

/** Apple platforms treat Meta as the "command" key; everywhere else it is Control. */
function isApple(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = (navigator as { platform?: string; userAgent?: string }).platform ?? '';
  return (
    /mac|iphone|ipad|ipod/i.test(platform) || /Macintosh|iPhone|iPad/.test(navigator.userAgent)
  );
}

const MODIFIERS = new Set(['mod', 'ctrl', 'control', 'meta', 'shift', 'alt', 'option']);

/**
 * Matches a declarative shortcut such as `'mod+shift+k'`.
 *
 * Exact, not permissive: an unspecified modifier must be absent, so `shift+k` does not
 * accidentally fire on `ctrl+shift+k`. Key matching is case-insensitive, and `mod` follows
 * the platform convention above.
 */
export function matchesShortcut(
  event: {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
  },
  shortcut: string,
): boolean {
  if (typeof shortcut !== 'string' || shortcut.length === 0) return false;
  const parts = shortcut
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const key = parts.find((part) => !MODIFIERS.has(part));
  if (key === undefined || event.key.toLowerCase() !== key) return false;

  const wantsMod = parts.includes('mod');
  const wantsCtrl = wantsMod || parts.includes('ctrl') || parts.includes('control');
  const wantsMeta = wantsMod || parts.includes('meta');
  const wantsShift = parts.includes('shift');
  const wantsAlt = parts.includes('alt') || parts.includes('option');

  // On Apple, `mod` is Meta; elsewhere it is Control. A plain `ctrl`/`meta` is literal.
  const modIsApple = isApple();
  const needCtrl = wantsMod ? !modIsApple : wantsCtrl;
  const needMeta = wantsMod ? modIsApple : wantsMeta;
  return (
    event.ctrlKey === needCtrl &&
    event.metaKey === needMeta &&
    event.shiftKey === wantsShift &&
    event.altKey === wantsAlt
  );
}
