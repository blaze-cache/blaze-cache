/**
 * Fixed-height windowing math for the entries table.
 *
 * `loadMore()` can append page after page; without a window, a thousand loaded rows mean
 * a thousand `<tr>`s in the DOM. The table therefore renders only the visible slice plus
 * an overscan margin, with empty spacer rows standing in for everything above and below
 * — the same total height, so the scrollbar stays honest.
 *
 * The logic is a pure function on purpose: the SSR suite can assert the window without a
 * DOM, and the component stays a thin renderer of it.
 */

/** Rows rendered above and below the visible window, so a fling does not blank out. */
export const OVERSCAN_ROWS = 10;

/** Row height assumed before the first measurement (matches the stylesheet's row padding). */
export const FALLBACK_ROW_PX = 38;

/** Viewport height assumed before measurement — mirrors the CSS `max-height` of the wrap. */
export const FALLBACK_VIEWPORT_PX = 260;

export interface RowWindow {
  /** First row index to render (inclusive). */
  start: number;
  /** Last row index to render (exclusive). */
  end: number;
  /** Spacer height above the window in px; `0` when the window starts at the top. */
  topPad: number;
  /** Spacer height below the window in px; `0` when the window reaches the end. */
  bottomPad: number;
  /** `true` when the table is windowed; `false` when every row fits (render them all). */
  virtualized: boolean;
}

export interface RowWindowInput {
  rowCount: number;
  scrollTop: number;
  /** Measured (or fallback) height of one row in px. */
  rowHeight: number;
  /** Measured (or fallback) height of the scroll wrap in px. */
  viewportHeight: number;
  /** Defaults to {@link OVERSCAN_ROWS}. */
  overscan?: number;
}

/**
 * The slice of `rows` to render for a scroll position.
 *
 * Small tables never window: when every row plus both margins fits in the viewport the
 * full list is returned, which keeps fixtures (and SSR) rendering exactly what they ask
 * for. A `scrollTop` left over from a longer list is clamped into the current one.
 */
export function computeRowWindow({
  rowCount,
  scrollTop,
  rowHeight,
  viewportHeight,
  overscan = OVERSCAN_ROWS,
}: RowWindowInput): RowWindow {
  const height = Math.max(1, rowHeight);
  const visible = Math.ceil(Math.max(1, viewportHeight) / height);
  if (rowCount <= visible + overscan * 2) {
    return { start: 0, end: rowCount, topPad: 0, bottomPad: 0, virtualized: false };
  }
  const first = Math.floor(Math.max(0, scrollTop) / height);
  // Clamp a stale scroll position (from a longer list) into the current one.
  const start = Math.max(0, Math.min(first - overscan, rowCount - visible - overscan));
  const end = Math.min(rowCount, Math.max(start + visible + overscan, first + visible + overscan));
  return {
    start,
    end,
    topPad: start * height,
    bottomPad: (rowCount - end) * height,
    virtualized: true,
  };
}
