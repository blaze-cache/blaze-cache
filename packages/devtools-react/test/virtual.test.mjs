/**
 * Stage 3 item 3: the entries table's fixed-height window.
 *
 * The math is pure, so it is tested without a DOM: SSR then only has to prove that the
 * component feeds it real rows (and that small fixtures never window at all).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FALLBACK_ROW_PX, OVERSCAN_ROWS, computeRowWindow } from '../dist/virtual.js';

describe('computeRowWindow', () => {
  it('renders every row while the table fits — small fixtures never window', () => {
    const range = computeRowWindow({
      rowCount: 20,
      scrollTop: 0,
      rowHeight: FALLBACK_ROW_PX,
      viewportHeight: 260,
    });
    assert.deepEqual(range, {
      start: 0,
      end: 20,
      topPad: 0,
      bottomPad: 0,
      virtualized: false,
    });
  });

  it('windows a long table to the visible rows plus the overscan margins', () => {
    const rowCount = 1_000;
    const rowHeight = 40;
    const viewportHeight = 400; // visible = 10 rows
    const top = computeRowWindow({ rowCount, scrollTop: 0, rowHeight, viewportHeight });
    assert.equal(top.virtualized, true);
    assert.equal(top.start, 0, 'the top of the list has no upper spacer');
    assert.equal(top.end, 10 + OVERSCAN_ROWS);
    assert.equal(top.topPad, 0);
    assert.equal(top.bottomPad, (rowCount - top.end) * rowHeight);

    const middle = computeRowWindow({
      rowCount,
      scrollTop: rowHeight * 100,
      rowHeight,
      viewportHeight,
    });
    assert.equal(middle.start, 100 - OVERSCAN_ROWS);
    assert.equal(middle.end, 100 + 10 + OVERSCAN_ROWS);
    assert.equal(middle.topPad, middle.start * rowHeight);
    assert.equal(middle.bottomPad, (rowCount - middle.end) * rowHeight);
    // Window plus both pads always accounts for every row: the scrollbar stays honest.
    assert.equal(
      middle.end - middle.start + (middle.topPad + middle.bottomPad) / rowHeight,
      rowCount,
    );
  });

  it('clamps a stale scroll position left over from a longer list', () => {
    const rowCount = 40;
    const rowHeight = 40;
    const range = computeRowWindow({
      rowCount,
      scrollTop: 100_000,
      rowHeight,
      viewportHeight: 400,
    });
    assert.equal(range.end, rowCount, 'the window still reaches the end of the shrunk list');
    assert.ok(range.start < rowCount, 'and still renders rows');
    assert.equal(
      range.topPad + (range.end - range.start) * rowHeight + range.bottomPad,
      rowCount * rowHeight,
      'the pads and window still sum to the full height',
    );
  });

  it('falls back to the documented row and viewport heights before measurement', () => {
    assert.equal(FALLBACK_ROW_PX, 38);
    const range = computeRowWindow({
      rowCount: 100,
      scrollTop: 0,
      rowHeight: FALLBACK_ROW_PX,
      viewportHeight: 260,
    });
    assert.equal(range.virtualized, true);
    assert.equal(range.end, Math.ceil(260 / FALLBACK_ROW_PX) + OVERSCAN_ROWS);
  });
});
