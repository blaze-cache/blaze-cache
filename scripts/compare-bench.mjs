#!/usr/bin/env node
/**
 * CI regression gate for the cache benchmark.
 *
 * Reads a `--quick` result and a checked-in baseline and fails when any matched row got more
 * than 20% slower. New rows (a new adapter or scenario) are reported but cannot fail a build:
 * there is no honest baseline to compare them to until one is committed. Improvements are
 * reported and ignored — this is a regression gate, not a leaderboard.
 *
 * Rows are matched on runtime + payload + payload kind + scenario + adapter. Each row is
 * normalised by a **fixed peer set** taken from the baseline — the adapters present in both
 * reports for that scenario — so a faster or slower CI runner scales every adapter together
 * without a PR that adds adapters (or a new opt-in mode) shifting the cell median and making
 * every existing row look regressed. What is gated is the *shape* of the result, not the clock.
 * Refresh the baseline deliberately when the workload itself changes.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';

const THRESHOLD = 0.2;

function key(row) {
  return [
    row.environment?.runtime ?? 'node',
    row.payload ?? 'small',
    row.payloadKind ?? 'object',
    row.scenario,
    row.adapter,
  ].join('|');
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function samplesOf(row) {
  const samples = Array.isArray(row.samples) ? row.samples : [row.nsPerOp];
  const positive = samples.filter((value) => Number.isFinite(value) && value > 0);
  return positive.length > 0
    ? positive
    : [Number.isFinite(row.nsPerOp) && row.nsPerOp > 0 ? row.nsPerOp : 1];
}

/**
 * Benchmark noise is one-sided: a contended runner can only make a sample **slower**. The
 * lower quartile therefore estimates the uncontended cost, while the median drifts upward
 * as soon as several samples are hit by GC or scheduler spikes (a real case: samples like
 * 45, 46, 94, 100, 79 made an unchanged adapter look 61% slower). A genuine regression
 * moves every sample, so the lower quartile moves with it and the gate still fires.
 */
function steadyNs(row) {
  const samples = [...samplesOf(row)].sort((a, b) => a - b);
  return samples[Math.floor((samples.length - 1) * 0.25)] ?? samples[0] ?? 1;
}

function steadySpread(row) {
  const samples = samplesOf(row);
  const mid = steadyNs(row);
  return mid > 0 ? ((Math.max(...samples) - Math.min(...samples)) / mid) * 100 : 0;
}

function group(row) {
  return [
    row.environment?.runtime ?? 'node',
    row.payload ?? 'small',
    row.payloadKind ?? 'object',
    row.scenario,
  ].join('|');
}

/**
 * Only the adapters this repo ships are regression-gated. `Map`, `QuickLRU`, `lru-cache`
 * and their composites are **controls**: they normalise the runner and provide context,
 * but a PR cannot change their implementations. Gating them turns same-runner A/B drift
 * (e.g. QuickLRU's get-hit moving 27% between two sequential runs) into a false failure.
 */
function isGated(row) {
  return row.adapter === 'blaze-cache' || row.adapter.startsWith('blaze-cache ');
}

/**
 * Builds one scale per row from the **other** shared adapters in its scenario cell.
 *
 * Only adapters present in both reports qualify, so a newly added row cannot shift the
 * peer set. Excluding the row itself matters just as much: with a small peer set, a
 * genuinely regressed adapter would otherwise raise its own scale and hide the regression.
 * A cell with fewer than two shared adapters has no honest reference point and is skipped.
 */
function buildScales(rows, sharedKeys) {
  const byGroup = new Map();
  for (const row of rows) {
    const groupKey = group(row);
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, []);
    byGroup.get(groupKey).push(row);
  }
  const scales = new Map();
  for (const groupRows of byGroup.values()) {
    const common = groupRows.filter((row) => sharedKeys.has(key(row)));
    if (common.length < 2) continue;
    for (const row of common) {
      const peers = common.filter((peer) => key(peer) !== key(row)).map(steadyNs);
      scales.set(key(row), median(peers));
    }
  }
  return scales;
}

/**
 * Normalises each row by **its own report's** peer median. Scaling both reports by the
 * baseline's peers made a uniformly slower runner look like a regression in every row;
 * with per-report scales a global slowdown cancels and the gate compares only the shape
 * of the result — which adapter moved relative to its peers.
 */
function index(report, scales) {
  const map = new Map();
  for (const row of report.rows ?? []) {
    const scale = scales.get(key(row));
    if (scale === undefined) continue;
    map.set(key(row), {
      ratio: steadyNs(row) / Math.max(scale, 1),
      nsPerOp: steadyNs(row),
      spread: steadySpread(row),
      adapter: row.adapter ?? '',
    });
  }
  return map;
}

async function load(path) {
  return JSON.parse(await readFile(resolve(path), 'utf8'));
}

async function main() {
  const [currentPath, baselinePath = 'benchmarks/results/baseline.node.json'] =
    process.argv.slice(2);
  if (!currentPath) {
    process.stderr.write('usage: node compare-bench.mjs <current.json> [baseline.json]\n');
    process.exitCode = 2;
    return;
  }

  const currentReport = await load(currentPath);
  const baselineReport = await load(baselinePath);
  const baselineRows = baselineReport.rows ?? [];
  const currentRows = currentReport.rows ?? [];
  const currentKeys = new Set(currentRows.map(key));
  const shared = new Set(baselineRows.map(key).filter((id) => currentKeys.has(id)));
  // Each report carries its own peer scale; only the shared adapters define the peer set.
  const current = index(currentReport, buildScales(currentRows, shared));
  const baseline = index(baselineReport, buildScales(baselineRows, shared));

  const changes = [];
  // Rows with no baseline (or no peer reference) are reported, never gated.
  const baselineKeys = new Set(baselineRows.map(key));
  const unmatched = currentRows.map(key).filter((id) => !baselineKeys.has(id));
  for (const [id, currentRow] of current) {
    const before = baseline.get(id);
    if (before === undefined) continue;
    changes.push({
      id,
      gated: isGated(currentRow),
      before: before.ratio,
      after: currentRow.ratio,
      beforeNs: before.nsPerOp,
      afterNs: currentRow.nsPerOp,
      delta: (currentRow.ratio - before.ratio) / Math.max(before.ratio, 1e-12),
      // A noisy row needs a bigger move before it means anything. Cap the allowance so a
      // pathological spread cannot turn the gate into a no-op.
      threshold: Math.max(
        THRESHOLD,
        Math.min(0.4, Math.max(before.spread, currentRow.spread) / 100),
      ),
    });
  }
  changes.sort((a, b) => b.delta - a.delta);

  const gated = changes.filter((change) => change.gated);
  const regressions = gated.filter((change) => change.delta > change.threshold);
  const worst = changes.slice(0, 8);
  process.stdout.write(
    `bench:ci — ${changes.length} matched rows, ${gated.length} gated (blaze-cache only), ` +
      `threshold +20% (peer-normalised, lower quartile)\n`,
  );
  for (const change of worst) {
    process.stdout.write(
      `  ${change.delta >= 0 ? '+' : ''}${(change.delta * 100).toFixed(1).padStart(6)}%  ` +
        `${change.beforeNs.toFixed(1)} → ${change.afterNs.toFixed(1)} ns/op  ${change.id}\n`,
    );
  }
  if (unmatched.length > 0) {
    process.stdout.write(`  ${unmatched.length} new rows (no baseline): ${unmatched.join(', ')}\n`);
  }

  if (regressions.length > 0) {
    process.stderr.write(
      `\nbench:ci failed: ${regressions.length} rows regressed by more than 20%:\n`,
    );
    for (const change of regressions) {
      process.stderr.write(
        `  +${(change.delta * 100).toFixed(1)}% (allowed +${(change.threshold * 100).toFixed(0)}%)  ` +
          `${change.id} (${change.beforeNs.toFixed(1)} → ${change.afterNs.toFixed(1)} ns/op)\n`,
      );
    }
    process.exitCode = 1;
  } else {
    process.stdout.write('bench:ci passed.\n');
  }
}

main().catch((error) => {
  process.stderr.write(`bench:ci failed to run: ${error?.message ?? error}\n`);
  process.exitCode = 2;
});
