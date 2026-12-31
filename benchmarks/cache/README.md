# Cache benchmark

How fast is `@blaze-cache/core` — really — and how does each release compare with the one
before it? This suite times blaze **against previous versions of itself**: every row is a
blaze configuration, never another library, and a release A/B runs the same suite on two
trees (the previous release in a temporary worktree, the current one here) and diffs the
rows. The same suite runs in Node and, via [`../browser/`](../browser/), in a real browser.
Published numbers and methodology live in
[`docs/benchmarks/RESULTS.md`](../../docs/benchmarks/RESULTS.md).

## Run it

```sh
pnpm bench                  # builds the wasm + core, then the full table (~40s)
pnpm bench -- --quick       # ~10s smoke run
pnpm bench -- --filter=get  # only scenarios whose id contains "get"
pnpm bench -- --capacity=5000
pnpm bench -- --json        # results as JSON
pnpm bench -- --payload=large --payload-kind=bytes
pnpm bench -- --matrix      # all five payload sizes in one report
pnpm bench -- --stage2      # include the opt-in js-storage / bytes adapters
```

`pnpm bench` rebuilds the wasm and the core first, so the numbers are never taken against a
stale binary, and runs `node` with `--expose-gc` so garbage can be collected _between_
samples rather than during them. Without `--expose-gc` the table still prints, but the
spread column gets noisier.

## What is compared

Each scenario picks the blaze configuration(s) relevant to it:

| Adapter                     | Store                                          | When it runs                                           |
| --------------------------- | ---------------------------------------------- | ------------------------------------------------------ |
| `blaze-cache`               | Rust core, through wasm                        | every scenario — the row every A/B compares            |
| `blaze-cache + tiered`      | core + tiered offline-storage bookkeeping      | `mixed-90-10`, `full-featured` (the feature scenarios) |
| `blaze-cache + binding`     | core + query indexes + one live subscription   | `mixed-90-10`, `full-featured` (the load scenarios)    |
| `blaze-cache + persistence` | core + real write-through layer                | `persistence-flush`, `hydration`                       |
| `blaze-cache (js storage)`  | opt-in JS-authoritative mode (`storage: 'js'`) | `--stage2` only                                        |
| `blaze-cache (bytes)`       | opt-in zero-copy byte value path               | `--stage2` only, bytes payloads                        |

The tiered row exists so the offline-storage bookkeeping added in 0.5.0 is measured beside
plain blaze on the identical load — the gap between the two rows is exactly that
bookkeeping, and `bench:ci` gates it against regressing further. The binding row does the
same for the mounted overhead a framework binding pays: the opt-in query indexes plus one
live value subscription through the shared multiplexer, held for the whole run like a
mounted component holds them. Where a scenario has a
single adapter its `vs best` column reads `1.00x`; the column only carries information in
the multi-variant scenarios.

## Payload matrix

`--payload=tiny|small|medium|large|massive` (≤64 B, ~1 KB, ~10 KB, ~100 KB, ~1 MB) and
`--payload-kind=object|bytes` select one cell of a 5 × 2 matrix; `--matrix` runs all five sizes
at once. Values come from a small pool of shared references, so the number measures the cost of
the boundary crossing at a given working-set size — never the cost of building a fresh 1 MB
object on every `set`. This matters because blaze stores values **by reference**: if payload
size barely moves `get`/`set`, the original "serialising JS objects is the bottleneck" premise
is wrong. The published matrix shows exactly that — see
[`docs/benchmarks/RESULTS.md`](../../docs/benchmarks/RESULTS.md).

## Scenarios

Ten: three diagnostics, one control, the headline, five scenario types added in Stage 1.
`overwrite`, `get-with-ttl` and `set-with-tags` were folded into the headline — they measured
TTL and tags _in isolation_, and their story is now told by the control/headline pair.

| Scenario                 | Adapters               | What it measures                                                          |
| ------------------------ | ---------------------- | ------------------------------------------------------------------------- |
| `fill`                   | blaze                  | cold insert of `capacity` distinct keys                                   |
| `get-hit`                | blaze                  | random reads over the resident set                                        |
| `get-miss`               | blaze                  | reads from a disjoint namespace, against a full cache                     |
| `mixed-90-10`            | blaze, tiered, binding | 90/10 hot-read/cold-write under pressure — **the control**                |
| `full-featured`          | blaze, tiered, binding | the same load plus TTL, tags and periodic invalidation — **the headline** |
| `ttl-churn`              | blaze                  | lazy expiry reclamation on every read                                     |
| `eviction-pressure`      | blaze                  | a reclaim on every write into a full cache                                |
| `tag-invalidation-scale` | blaze                  | a 128-tag index under a background read load                              |
| `persistence-flush`      | blaze + persistence    | a whole 10 000-record flush (reported per record)                         |
| `hydration`              | blaze + persistence    | restoring 10 000 stored records (reported per record)                     |

The persistence pair is async: one timed operation is the whole batch, divided by the record
count so its `ns/op` is comparable to the point operations. blaze uses its real write-through
layer over an in-memory `CachePersistence` adapter; Node has no IndexedDB.

## Results

Published numbers for Node **and** headless Chrome, across all five payload sizes and both value
representations, are in [`docs/benchmarks/RESULTS.md`](../../docs/benchmarks/RESULTS.md), with
the raw JSON in [`../results/`](../results/). The published comparisons are **version A/Bs**
— `0.5.0-rc.1` vs `0.4.0` is the current one — run on one machine with the previous release
built in a temporary worktree and measured alternately with the current tree. Numbers move
with the machine, so cross-version claims only ever come from a same-machine A/B; there is no
"faster than library X" claim anywhere in this suite by design.

## Browser and CI

`pnpm bench:browser` (from the repo root) starts Vite, drives headless Chrome with Playwright
and runs **this exact suite** — same harness, same probes, same scenarios — through the browser
adapter registry, where blaze fetches its own wasm asset over HTTP. Node suites remain the CI
regression gate. `pnpm bench:ci` runs `--quick` (5 samples × 60 ms), compares each row's raw
ns/op against [`../results/baseline.node.json`](../results/baseline.node.json) — lower
quartile of the samples, with a spread-scaled allowance — and fails any regression above 20%.
There are no rival adapters left to normalise by, so the checked-in baseline is only
meaningful on the machine that produced it: refresh it deliberately when the workload
changes. In CI the baseline is instead regenerated **from the base revision on the same
runner** before the PR head is measured, so laptop-vs-hosted-runner drift cannot fail a PR.

## Methodology

- **Identical work, not similar work.** Every variant in a scenario is fed the same
  precomputed key sequence — a deterministic, pre-shuffled ring indexed with `i & mask`
  rather than `i % n`, so the modulo is a bitmask and costs the same negligible amount for
  everyone. Reads hit a random resident key, not a walk a prefetcher could make free.
- **Calibrated batches.** A batch is doubled until it costs ~20 ms, then scaled to ~120 ms,
  so a 90 ns read and a 1.7 µs flush are measured over comparable spans instead of one of
  them being timed by a clock noisier than the work itself.
- **Warm-up, then median.** Three discarded batches let the JIT reach its steady tier;
  the reported figure is the median of the recorded samples, with the full range kept for
  the spread column. `prepare` runs outside the timed region, so `fill` is not charged for
  the `clear()` that makes each batch a genuine cold fill.
- **Equivalence is asserted before anything is timed.** Each variant is built fresh and
  asked for its `probe` observations, which must be _deeply equal_ across all of them —
  for the multi-variant scenarios that is the invariant that tiered bookkeeping or a live
  subscription does not change observable behaviour. A missing method, an option silently
  ignored or an adapter
  storing nothing fails here, loudly, rather than quietly producing a flattering number.
  The smoke tests include a case that _proves the guard still rejects_ an unequal pair.
- **Every `op` returns what it read.** Not decoration: a discarded `get` is a pure read
  with an unused result, which is exactly what a compiler may delete. A scenario once
  reported a `Map.get` loop at **11.0 ns/op while `get-hit` reported 33.1 ns/op for an
  identical lookup — in the same run**: the loop had been optimised down to its index
  arithmetic, with the lookup removed. Returning the value is what makes that scenario's
  row mean anything.

## Layout

| File                          | Role                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| `bench.mjs`                   | CLI, table rendering, `--json`/`--out`                                              |
| `runner.mjs`                  | orchestration: validate a scenario, then measure it (shared with the browser)       |
| `harness.mjs`                 | calibration, warm-up, sampling, median/spread, async pair                           |
| `payloads.mjs`                | the 5 × 2 payload matrix and its shared-reference factory                           |
| `scenarios.mjs`               | the ten workloads and their probes                                                  |
| `stores.mjs`                  | the blaze adapter configurations, plus the persistence stand-in (shared w/ browser) |
| `adapters.mjs`                | Node registry: supplies the wasm bytes read from disk                               |
| `adapters.browser.mjs`        | browser registry: lets core fetch its own wasm asset                                |
| `test/bench.test.mjs`         | guards the machinery (run by `pnpm -r test`)                                        |
| `test/compare-bench.test.mjs` | guards the `bench:ci` regression gate                                               |
| `../browser/`                 | Vite + Playwright workspace that runs this suite in Chrome                          |

`test/bench.test.mjs` runs against the built `dist/` plus the wasm binary, so it needs
`pnpm build:wasm` to have run — the same requirement as the core suite.
