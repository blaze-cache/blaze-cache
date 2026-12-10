#!/usr/bin/env node
/**
 * CI regression gate for the cache benchmark.
 *
 * Reads a `--quick` result and a checked-in (or same-job generated) baseline and fails when
 * any matched row got more than 20% slower. The suite measures **blaze only** — one
 * implementation, compared against the previous version of itself — so there are no rival
 * adapters to normalise against: the gate compares raw ns/op, row for row.
 *
 * Rows are matched on runtime + payload + payload kind + scenario + adapter. Each row is
 * reported by the **lower quartile** of its samples (the steady cluster): benchmark noise is
 * one-sided — a contended runner can only make a sample slower — so the median drifts upward
 * the moment several samples hit GC or scheduler spikes, while a genuine regression moves
 * every sample and takes the quartile with it. A noisy row needs a bigger move before it
 * means anything: the allowance grows with the row's own spread, capped at 40%.
 *
 * In CI the baseline is generated from the base revision **on the same runner minutes
 * earlier** (see the `bench` job in js.yml), so a raw comparison isolates the PR's change.
 * The checked-in baseline exists for local runs and is only meaningful on the machine that
 * produced it — refresh it deliberately when the workload itself changes.
 *
 * New rows (an adapter or scenario the baseline predates) are reported but cannot fail a
 * build: there is no honest baseline to compare them to until one is committed.
 * Improvements are reported and ignored — this is a regression gate, not a leaderboard.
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

function samplesOf(row) {
  const samples = Array.isArray(row.samples) ? row.samples : [row.nsPerOp];
  const positive = samples.filter((value) => Number.isFinite(value) && value > 0);
  return positive.length > 0
    ? positive
    : [Number.isFinite(row.nsPerOp) && row.nsPerOp > 0 ? row.nsPerOp : 1];
}

/**
 * The uncontended cost of a row: its lower quartile. The median is kept out of the gate
 * deliberately — a real case: samples like 45, 46, 94, 100, 79 made an unchanged row look
 * 61% slower by the median while the steady cluster had not moved at all.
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

function index(report) {
  const map = new Map();
  for (const row of report.rows ?? []) {
    map.set(key(row), { nsPerOp: steadyNs(row), spread: steadySpread(row) });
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
  const current = index(currentReport);
  const baseline = index(baselineReport);

  const changes = [];
  // Rows with no baseline are reported, never gated.
  const baselineKeys = new Set(baselineRows.map(key));
  const unmatched = currentRows.map(key).filter((id) => !baselineKeys.has(id));
  for (const [id, currentRow] of current) {
    const before = baseline.get(id);
    if (before === undefined) continue;
    changes.push({
      id,
      before: before.nsPerOp,
      after: currentRow.nsPerOp,
      delta: (currentRow.nsPerOp - before.nsPerOp) / Math.max(before.nsPerOp, 1e-12),
      // A noisy row needs a bigger move before it means anything. Cap the allowance so a
      // pathological spread cannot turn the gate into a no-op.
      threshold: Math.max(
        THRESHOLD,
        Math.min(0.4, Math.max(before.spread, currentRow.spread) / 100),
      ),
    });
  }
  changes.sort((a, b) => b.delta - a.delta);

  const regressions = changes.filter((change) => change.delta > change.threshold);
  const worst = changes.slice(0, 8);
  process.stdout.write(
    `bench:ci — ${changes.length} matched rows, ` +
      `threshold +20% (raw ns/op, lower quartile of ${currentRows.length} current rows)\n`,
  );
  for (const change of worst) {
    process.stdout.write(
      `  ${change.delta >= 0 ? '+' : ''}${(change.delta * 100).toFixed(1).padStart(6)}%  ` +
        `${change.before.toFixed(1)} → ${change.after.toFixed(1)} ns/op  ${change.id}\n`,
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
          `${change.id} (${change.before.toFixed(1)} → ${change.after.toFixed(1)} ns/op)\n`,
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
