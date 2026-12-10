/**
 * Guards the CI performance gate itself. A gate that silently accepts a 25% regression is
 * worse than no gate: it looks like coverage. These run the real CLI over tiny fixture reports.
 *
 * The suite is blaze-only — it compares one implementation against the previous version of
 * itself — so the gate reads raw ns/op with no peer normalisation. The fixtures are all
 * blaze-labelled rows for exactly that reason.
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

/** One scenario cell: the headline blaze row, as the suite now reports it. */
function report(nsPerOp) {
  return { rows: [row('blaze-cache', nsPerOp)] };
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

  it('reports but does not gate a row the baseline predates', async () => {
    // A PR that adds a new variant (the tiered row, once) has no honest baseline to be
    // judged against until one is committed — it must not fail the build, and it must
    // not shift anything else either: matching is row-for-row, not cell-wide.
    const baseline = report(100);
    const current = report(100);
    current.rows.push(row('blaze-cache + tiered', 5000));
    const { stdout } = await compareReports(current, baseline);
    assert.match(stdout, /bench:ci passed/);
    assert.match(stdout, /1 new rows \(no baseline\)/);
  });

  it('ignores one-sided noise spikes in a single row', async () => {
    // The reported case: two clean samples then three contended ones. The median drifted
    // to the slow cluster and made an unchanged row look 60% slower; the lower quartile
    // — the gate's statistic — stays with the steady cluster.
    const baseline = {
      rows: [row('blaze-cache', 44, [43, 44, 45, 45, 44])],
    };
    const current = {
      rows: [row('blaze-cache', 79, [45, 46, 94, 100, 79])],
    };
    const { stdout } = await compareReports(current, baseline);
    assert.match(stdout, /bench:ci passed/);
  });

  it('compares raw ns/op — a uniformly slower runner is a failure, not a scale factor', async () => {
    // There are no rival adapters left to normalise with, so the checked-in baseline is
    // only meaningful on the machine that produced it (CI regenerates its base on the
    // same runner instead). Enshrine that: uniform slowdowns are caught, not cancelled.
    const baseline = { rows: [row('blaze-cache', 100)] };
    const current = { rows: [row('blaze-cache', 300)] };
    await assert.rejects(
      () => compareReports(current, baseline),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /regressed by more than 20%/);
        return true;
      },
    );
  });

  it('still fails when every sample of a row is genuinely slower', async () => {
    const baseline = {
      rows: [row('blaze-cache', 100, [100, 100, 100])],
    };
    const current = {
      rows: [row('blaze-cache', 150, [150, 150, 150])],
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
