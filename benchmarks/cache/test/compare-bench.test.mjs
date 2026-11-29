/**
 * Guards the CI performance gate itself. A gate that silently accepts a 25% regression is
 * worse than no gate: it looks like coverage. These run the real CLI over tiny fixture reports.
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../../../scripts/compare-bench.mjs', import.meta.url));

function row(adapter, nsPerOp, samples) {
  return {
    environment: { runtime: 'node' },
    payload: 'tiny',
    payloadKind: 'object',
    scenario: 'get-hit',
    adapter,
    nsPerOp,
    ...(samples === undefined ? {} : { samples }),
  };
}

/** A fixed reference row plus the one under test: the ratio is what the gate compares. */
function report(nsPerOp) {
  return { rows: [row('Map', 100), row('blaze-cache', nsPerOp)] };
}

async function compareReports(current, baseline) {
  const dir = await mkdtemp(join(tmpdir(), 'blaze-bench-gate-'));
  const currentPath = join(dir, 'current.json');
  const baselinePath = join(dir, 'baseline.json');
  await writeFile(currentPath, JSON.stringify(current));
  await writeFile(baselinePath, JSON.stringify(baseline));
  return run(process.execPath, [SCRIPT, currentPath, baselinePath], {
    cwd: process.cwd(),
  });
}

function compare(current, baseline) {
  return compareReports(report(current), report(baseline));
}

describe('bench:ci regression gate', () => {
  it('passes when a row is unchanged', async () => {
    const { stdout } = await compare(100, 100);
    assert.match(stdout, /bench:ci passed/);
  });

  it('passes on a small regression inside the threshold', async () => {
    const { stdout } = await compare(110, 100);
    assert.match(stdout, /bench:ci passed/);
  });

  it('fails on a regression over 20%', async () => {
    await assert.rejects(
      () => compare(200, 100),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /regressed by more than 20%/);
        return true;
      },
    );
  });

  it('ignores a new adapter without shifting the ratios of existing rows', async () => {
    // A PR that adds a slow opt-in mode used to inflate the cell median, making every
    // pre-existing row look regressed. The scale must come from the baseline's peer set only.
    const baseline = report(100);
    const current = report(100);
    current.rows.push(row('blaze-cache (js storage)', 5000));
    const { stdout } = await compareReports(current, baseline);
    assert.match(stdout, /bench:ci passed/);
    assert.match(stdout, /1 new rows \(no baseline\)/);
  });

  it('ignores one-sided noise spikes in a single adapter', async () => {
    // The reported case: two clean samples then three contended ones. The median drifted
    // to the slow cluster and made an unchanged adapter look 60% slower.
    const baseline = {
      rows: [row('Map', 32, [32, 32, 31, 32, 32]), row('blaze-cache', 44, [43, 44, 45, 45, 44])],
    };
    const current = {
      rows: [row('Map', 32, [32, 32, 31, 32, 33]), row('blaze-cache', 79, [45, 46, 94, 100, 79])],
    };
    const { stdout } = await compareReports(current, baseline);
    assert.match(stdout, /bench:ci passed/);
  });

  it('ignores a uniformly slower runner by scaling each report by its own peers', async () => {
    const baseline = { rows: [row('Map', 100), row('blaze-cache', 200)] };
    const current = { rows: [row('Map', 150), row('blaze-cache', 300)] };
    const { stdout } = await compareReports(current, baseline);
    assert.match(stdout, /bench:ci passed/);
  });

  it('reports but does not gate rival control adapters', async () => {
    // The same-runner A/B gate measures the PR head, then checks out the base tree and
    // measures again. A control adapter can drift 27% between those sequential runs even
    // though its implementation is identical — it is a normaliser, not shipped code.
    const baseline = {
      rows: [row('Map', 100), row('blaze-cache', 100), row('QuickLRU', 100)],
    };
    const current = {
      rows: [row('Map', 100), row('blaze-cache', 100), row('QuickLRU', 200)],
    };
    const { stdout } = await compareReports(current, baseline);
    assert.match(stdout, /bench:ci passed/);
    assert.match(stdout, /1 gated \(blaze-cache only\)/);
    assert.match(stdout, /\+\s*100\.0%.*QuickLRU/);
  });

  it('still fails when every sample of one adapter is genuinely slower', async () => {
    const baseline = {
      rows: [row('Map', 100, [100, 100, 100]), row('blaze-cache', 100, [100, 100, 100])],
    };
    const current = {
      rows: [row('Map', 100, [100, 100, 100]), row('blaze-cache', 150, [150, 150, 150])],
    };
    await assert.rejects(
      () => compareReports(current, baseline),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /regressed by more than 20%/);
        return true;
      },
    );
  });
});
