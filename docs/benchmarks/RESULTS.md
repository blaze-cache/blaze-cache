# Blaze Cache — published benchmark results

**Suite:** `0.4.0-beta.3` Stage 1 · **Generated:** 2026-11-20 · **Baseline:** `0.4.0-beta.2` ·
**Latest:** `0.5.0-rc.1` vs `0.4.0` same-machine A/B — 2026-12-10

These are the numbers Stage 1 exists to produce: the same ten scenarios, five payload sizes
and two value representations in **both Node and a real browser**, with the raw machine-readable
outputs checked in next to them. Their job is to tell us whether the hybrid-memory hypothesis
in the [0.4.0 roadmap](../plan/0.4.0-roadmap.md) is worth building — not to win an argument.

> **Read the caveat first.** Values are held **by reference** in the Rust slab. Neither `get`
> nor `set` serialises a payload; the cost under test is the **boundary crossing and the
> bookkeeping** (key marshalling, tag `Vec<String>` marshalling, TTL/SIEVE/tag maintenance).
> A larger object therefore should _not_ make `get`/`set` much slower — and in these numbers it
> does not. That is evidence against the "serialising JS objects is the bottleneck" premise,
> and is the reason Stage 2 is gated rather than assumed.

## Hardware and versions

|          | Node suite                                  | Browser suite                                                   |
| -------- | ------------------------------------------- | --------------------------------------------------------------- |
| Machine  | Apple M2, 8 logical cores, macOS            | same machine, headless Google Chrome 157                        |
| Runtime  | Node v24.5.0                                | Chrome/157.0.0.0 (headless)                                     |
| Wasm     | `wasm-pack` 0.15.0, `--target web`, release | identical binary, fetched over HTTP by Vite                     |
| Capacity | 10 000 entries                              | 10 000 entries                                                  |
| Samples  | 7 recorded × ~120 ms, 3 discarded warm-ups  | identical                                                       |
| Clock    | `process.hrtime.bigint()`                   | `performance.now()` (coarser; batches calibrated to tens of ms) |

Raw outputs (one row per scenario × adapter × payload size; includes every sample, spread and
environment block):

- [`node-matrix-object.json`](../../benchmarks/results/node-matrix-object.json) — 5 sizes × structured-cloneable objects
- [`node-matrix-bytes.json`](../../benchmarks/results/node-matrix-bytes.json) — 5 sizes × `Uint8Array`
- [`browser-matrix-object.json`](../../benchmarks/results/browser-matrix-object.json)
- [`browser-matrix-bytes.json`](../../benchmarks/results/browser-matrix-bytes.json)
- [`baseline.node.json`](../../benchmarks/results/baseline.node.json) — the checked-in CI gate baseline (`--quick`)
- [`framework.json`](../../benchmarks/results/framework.json) — TanStack Query / SWR / blaze cache-store comparison (Node)
- [`rc1-vs-040-node-040.json`](../../benchmarks/results/rc1-vs-040-node-040.json),
  [`rc1-vs-040-node-rc1.json`](../../benchmarks/results/rc1-vs-040-node-rc1.json),
  [`rc1-vs-040-browser-040.json`](../../benchmarks/results/rc1-vs-040-browser-040.json) and
  [`rc1-vs-040-browser-rc1.json`](../../benchmarks/results/rc1-vs-040-browser-rc1.json) — the
  `0.5.0-rc.1` vs `0.4.0` A/B (pooled, two interleaved runs per side)

Reproduce: `pnpm bench -- --matrix` and `pnpm bench:browser -- --matrix` (add
`--payload-kind=bytes` for the typed-array half). Both accept `--json`.

## Methodology in one paragraph

Every adapter in a scenario receives the **same precomputed, pre-shuffled key ring** and is
called through the same one-call-deep wrapper. Before any timing, each adapter is built fresh
and asked for a `probe`; the observations must be **deeply equal across adapters** or the run
aborts. A batch is doubled until it costs ~20 ms and scaled to land near 120 ms, so a 20 ns
`Map.get` and a 200 ns wasm round trip are timed over comparable spans. Three warm-up batches
are discarded; the reported figure is the **median** of seven recorded batches and the full
range is kept as the spread column. `prepare()` runs outside the timed region. Values come
from a small pool of shared references — a 1 MB value is allocated sixteen times, not once per
key, so the number never measures the value generator. The persistence pair times a whole
10 000-record flush/restore as one operation and divides by the record count; its `ns/op` is
therefore **per record**, not per batch.

## The premise test: payload size barely matters

blaze-cache, `ns/op` (lower is better). Tiny = ≤64 B, small ≈1 KB, medium ≈10 KB, large ≈100 KB,
massive ≈1 MB.

| Scenario        | Runtime | tiny | small | medium | large | massive |
| --------------- | ------- | ---: | ----: | -----: | ----: | ------: |
| `get-hit`       | Node    |   93 |   112 |    107 |   107 |     108 |
| `full-featured` | Node    |  169 |   184 |    183 |   183 |     191 |
| `get-hit`       | Browser |   86 |    86 |     86 |    85 |      90 |
| `full-featured` | Browser |  184 |   209 |    208 |   194 |     193 |

Both value representations say the same thing (the `Uint8Array` tables differ by a few ns, not
by an order of magnitude). A 16 000× increase in payload size moves a hot read by roughly
10–20 ns and a full-featured operation by roughly 10–25 ns — within the run-to-run drift of
the suite. **There is no payload-size cliff.** The remaining cost is the crossing itself, which
a raw-key scratch buffer already reduces for repeated keys; that is the cost Stage 2 would have
to attack, and it is far smaller than the original proposal assumed.

## The headline: `full-featured`, small payload

Bounded, expiring, tag-invalidatable — the question this cache exists to answer. `ns/op`:

| Adapter                | Node / object | Node / bytes | Browser / object | Browser / bytes |
| ---------------------- | ------------: | -----------: | ---------------: | --------------: |
| Map + LRU + TTL + tags |         211.2 |        206.4 |            190.3 |           180.2 |
| QuickLRU + tag index   |     **109.3** |    **107.0** |         **88.2** |        **86.5** |
| lru-cache + tag index  |         231.3 |        234.7 |            100.0 |            91.1 |
| blaze-cache            |         183.6 |        190.3 |            208.6 |           194.2 |

Two comparisons are meaningful, and they point in opposite directions:

- **Against the three layers you would otherwise write and own** (an LRU on a `Map`, a deadline
  wrapped around every value, a tag mirror kept in step): blaze is **1.15× faster** in Node, and
  **about even — 8–10% slower** — in the browser. Whether that trade is worth it is not a
  speed question alone: blaze also owns the eviction callback, the stale-index bugs and the
  invalidation bookkeeping, and holds exactly `capacity` entries.
- **Against a library that implements LRU and TTL natively and only needs a hand-written tag
  mirror:** blaze is **1.7× slower** in Node and **2.2–2.4× slower** in the browser. Every `set`
  crosses the JS→wasm boundary and marshals key, deadline and a `Vec<String>` of tags; that is
  the premium the by-reference design pays for keeping the policy and the data in one place.

So: **no unqualified "faster than JavaScript" claim is supported by this data.** The honest
claim is narrower — blaze replaces a stack of application code at roughly the same cost, beats
that stack on Node reads, and pays a clear write-path premium against native LRU libraries.

## Feature-equivalent table (what the headline is compared against)

The same load plan without deadlines or tags — `mixed-90-10`, small payload, `ns/op`:

| Adapter                                   |  Node | Browser |
| ----------------------------------------- | ----: | ------: |
| Map (unbounded — does strictly less work) |  52.6 |    42.7 |
| QuickLRU                                  |  73.9 |    66.2 |
| lru-cache                                 | 183.1 |    68.5 |
| blaze-cache                               | 119.3 |   113.4 |

Read this beside the headline, not instead of it. The delta between the two tables is the price
of TTL + tags + invalidation on identical work. `Map` is a floor, not a rival: it has no
capacity, no TTL, no tags and no index, and in every pressure scenario it simply keeps every
key it is handed. QuickLRU and lru-cache hold between `maxSize` and `2 × maxSize` by design;
blaze holds exactly `capacity`.

## The five added scenarios

`ns/op` (per record for the two persistence rows), small payload, object values:

| Scenario                 |                                  Node |         Browser | What it isolates                                 |
| ------------------------ | ------------------------------------: | --------------: | ------------------------------------------------ |
| `ttl-churn`              |       blaze 110.8 vs 50.2 (Map stack) |    92.4 vs 36.0 | lazy expiry reclamation on access                |
| `eviction-pressure`      |        blaze 219.4 vs 62.2 (QuickLRU) |   197.0 vs 39.1 | a reclaim on every write                         |
| `tag-invalidation-scale` |        blaze 71.5 vs 15.2 (Map stack) |    56.6 vs 12.8 | a 128-tag index under a read load                |
| `persistence-flush`      | blaze 1415.0 vs 99.4 (QuickLRU queue) | 1536.2 vs 109.5 | write-through reconciliation + one batched write |
| `hydration`              |  blaze 127.1 vs 57.1 (QuickLRU queue) |   119.7 vs 33.7 | restoring 10 000 records into memory             |

The persistence premium is the largest gap in the suite, and it is not a serialization cost:
blaze's flush builds `PersistedRecord`s from live wasm entries, reconciles rows the core evicted
on its own, and commits through one `write()` call. The rivals copy references into a
`Map`-backed queue. In Node there is no IndexedDB, so both sides use an in-memory
`CachePersistence` adapter; the browser workspace runs the same code path, but the published
browser numbers also use the in-memory adapter so the two columns stay comparable. The run
that actually touches disk is published separately below, because those figures are not on the
same scale as anything in this table.

## Reading the spread

Some rows — notably the persistence pair and the short `--quick` gate — have wide spreads (up
to ~500% on one hydration sample). The reported statistic is a **median**, so a single outlier
does not move the central figure, but the range is printed rather than hidden. Gaps smaller
than the spread are ties. The CI gate is scenario-normalised against a fixed peer set (the
adapters common to both reports in each cell), trims single-sample GC spikes, and allows for the
remaining spread — adding a new adapter cannot shift the other rows' scale. Crucially, it
measures the **whole base tree on the same runner** immediately before the PR head (not just
the engine with the PR's adapters), so a new opt-in mode is never timed against an older binary
under the new mode's label; see
[`scripts/compare-bench.mjs`](../../scripts/compare-bench.mjs) and
[`.github/workflows/js.yml`](../../.github/workflows/js.yml).

## Suite layout

| Scenario                              | Adapters                                                                   | Category                 |
| ------------------------------------- | -------------------------------------------------------------------------- | ------------------------ |
| `fill`, `get-hit`, `get-miss`         | Map, QuickLRU, lru-cache, blaze                                            | diagnostic               |
| `mixed-90-10`                         | as above                                                                   | control for the headline |
| `full-featured`                       | Map + LRU + TTL + tags, QuickLRU + tag index, lru-cache + tag index, blaze | headline                 |
| `ttl-churn`, `tag-invalidation-scale` | the three full-featured stacks                                             | lifetime / features      |
| `eviction-pressure`                   | Map + LRU, QuickLRU, lru-cache, blaze                                      | lifetime                 |
| `persistence-flush`, `hydration`      | blaze + persistence, Map + queue, QuickLRU + queue                         | persistence              |

## Stage 2: measured deltas

Both opt-in modes were measured with the **same Stage 1 suite** (Node, capacity 10 000, 5
samples × ~60 ms, small payload) via `pnpm bench -- --stage2`; raw rows are in
[`stage2-node-object.json`](../../benchmarks/results/stage2-node-object.json) and
[`stage2-node-bytes.json`](../../benchmarks/results/stage2-node-bytes.json). These runs use a
different sample budget from the Stage 1 matrix above, so compare adapters **within** each run,
not the absolute numbers across the two sections.

`--stage2` is deliberately not the CI default. A js-storage validation fills 10 000 entries
before the plain blaze row is measured, growing the shared Wasm heap and slowing later rows in
the same process — an artifact of process-level measurement, not a product regression. The
`bench:ci` gate therefore runs the original adapter set only, so base and head are compared
like-for-like.

| Scenario        | Payload | `blaze-cache` (default) | `blaze-cache (js storage)` | `blaze-cache (bytes)` |
| --------------- | ------- | ----------------------: | -------------------------: | --------------------: |
| `get-hit`       | object  |                   125.4 |               150.8 (+20%) |                     — |
| `fill`          | object  |                   140.2 |               259.0 (+85%) |                     — |
| `full-featured` | object  |                   212.7 |               353.1 (+66%) |                     — |
| `get-hit`       | bytes   |                   123.5 |               155.7 (+26%) |          171.9 (+39%) |
| `fill`          | bytes   |                   133.8 |               257.1 (+92%) |        1063.2 (+695%) |
| `full-featured` | bytes   |                   175.3 |               292.0 (+67%) |          259.4 (+48%) |

**The hypothesis did not survive measurement.** The JS-authoritative store is _slower_ than
the default on every measured workload: a hot hit still crosses the Wasm boundary (now by id)
and then pays an extra JS `Map.get`, while the default `getRaw` already avoids key marshalling
with the shared scratch buffer. The bytes mode trades a copy on `set` for a view on `get`, but
the default never copies values at all — so it is a **capability** (genuine zero-copy for
binary payloads that must live in linear memory), not a speed win on these workloads. Both stay
opt-in for exactly this reason; enabling them is a deliberate trade, not an upgrade.

## Stage 3 (beta.3): devtools panel attached vs detached

Same-run A/B on one machine: the full browser suite at its default budget (capacity
10 000, 7 samples × ~120 ms, small/object) run twice back to back — once detached, once
with `--devtools` mounting the real `@blaze-cache/devtools-react` panel (open, single-tab
defaults) on every blaze cache the registry creates. Rival stores have no event bus, so
the panel never observes them and they double as the control group. Raw outputs:
[`beta3-devtools-detached.json`](../../benchmarks/results/beta3-devtools-detached.json)
and [`beta3-devtools-attached.json`](../../benchmarks/results/beta3-devtools-attached.json);
reproduce with the commands in
[`benchmarks/browser/README.md`](../../benchmarks/browser/README.md#devtools-overhead---devtools).

**Detached matches baseline — the gate.** Blaze's headline sits at 206.6 ns/op against
the published 208.6 — a −1% move, inside that row's ±8% spread. The 28 rival control rows
show no systematic shift between the runs (16 up, 12 down, median +0.2%), but they are not
perfectly flat: they range −4.8%…+17.7%, and five sit outside their own run-to-run spread —
`persistence-flush|QuickLRU + written queue` is the outlier at +17.7% on a ±12% row; the
other four are `fill|QuickLRU` (−4.8%), `get-hit|lru-cache` (+6.3%), `get-miss|lru-cache`
(+4.1%) and `ttl-churn|QuickLRU + tag index` (−4.3%). The gate is the blaze headline, and
with the control group otherwise in noise everything below is the panel, not the machine.
(This section uses the default sample budget; the Stage 4 rows used `--quick` — compare
within each section.)

`ns/op` on the blaze rows only, attached against detached:

| Scenario                 | detached | attached |        Δ | events the op emits        |
| ------------------------ | -------: | -------: | -------: | -------------------------- |
| `fill`                   |    125.2 |    1.9µs |   +1440% | one `set`                  |
| `get-hit`                |     95.4 |    1.9µs |   +1906% | one `hit`                  |
| `get-miss`               |     82.8 |    1.9µs |   +2164% | one `miss`                 |
| `mixed-90-10`            |    123.5 |    2.2µs |   +1659% | one, on average            |
| `full-featured`          |    206.6 |    2.3µs |    +991% | one `set`                  |
| `ttl-churn`              |     95.4 | 121.2µs¹ | +126969% | one `expire` (async²)      |
| `eviction-pressure`      |    227.9 |    5.1µs |   +2149% | `set` + `evict`            |
| `tag-invalidation-scale` |     65.7 |    1.8µs |   +2706% | one `hit`                  |
| `persistence-flush`      |    1.5µs |    1.5µs |      +1% | none (flush emits nothing) |
| `hydration`              |    161.7 |    162.1 |      +0% | none (restore emits none)  |

¹ ±46% spread, and a second run reproduced the magnitude (120.9 µs ±45%) — the noise is
render timing, not drift. ² `ttl-churn` is the suite's only async lifetime scenario: its
`await`ed op yields between iterations, so the panel's per-event render lands _inside_
the timed section. Treat that row as an upper bound that includes a full render per op,
not as a cache cost.

**What the attached column actually measures:** ~1.9 µs of main thread per cache
_event_ — reads emit `hit`/`miss` exactly like writes emit `set`, and the panel's one
listener records each (feed append → store emit → React schedule). The arithmetic closes:
one event per op costs ~1.9 µs, two cost 5.1 µs, and event-free paths (`flush`,
`hydrate`) move by at most +1%. At a real app's event rate that is ~2 µs per mutation —
about 0.2% of one core at 1 000 events/s. A synthetic tight loop that does nothing _but_
emit events will show roughly an order of magnitude on its blaze rows; the rival control
rows prove nothing else on the page moved.

## Stage 4: final speed optimization (before/after)

Same-run A/B: the committed pre-Stage-4 tree was built in a temporary worktree and measured
alternately with the working tree on the same machine, using the same `--quick` settings. Raw
outputs: [`stage4-node-before.json`](../../benchmarks/results/stage4-node-before.json),
[`stage4-node-after.json`](../../benchmarks/results/stage4-node-after.json),
[`stage4-browser-before.json`](../../benchmarks/results/stage4-browser-before.json) and
[`stage4-browser-after.json`](../../benchmarks/results/stage4-browser-after.json).

| Scenario                   | Node before |      Node after | Browser before |   Browser after |
| -------------------------- | ----------: | --------------: | -------------: | --------------: |
| `fill`                     |       124.1 |     127.9 (+3%) |          105.4 |     106.6 (+1%) |
| `full-featured` (headline) |       175.3 | **171.4 (−2%)** |          190.1 | **182.8 (−4%)** |
| `get-hit`                  |        94.4 |     95.2 (flat) |              — |               — |

The headline improved in **both** runtimes by 2–4% — small and inside the spread of the full
matrix, but consistent across three interleaved Node runs and a browser run. `fill` is a touch
slower because the raw path still encodes the key on the host; `get-hit` is unchanged, as the
data predicted. No feature-equivalent peer regressed beyond its spread, and `bench:ci` passes.

**What shipped:** a tagged raw-key write (`setRawWithTags`, plus a `setRawWithOneTag` fast path
for the common single-tag case) takes the key from `KeyScratch` and tags from a shared flat
`TagScratch`, so neither is marshalled per write; `setManyRaw` extends the same encoding to
batches; all offsets are validated in safe Rust, with malformed ranges degrading to no tags.
`cache.setBytesReserved(key, ptr, len)` is the advanced bytes-producer path for callers that
already wrote into the arena, so a decoder can avoid the JS→Wasm copy entirely.

**What did not ship:** interning tag names at the boundary would add a lookup to the common
single-tag case without evidence from the matrix that the `Vec<String>` copy is material; the
Stage 2 drop-log drain already carries ids cheaply. Both were left alone rather than adding
work for a hypothetical win. Overall the gate is met narrowly on the headline only — this is a
tuning stage, not an unqualified speed claim.

## 0.5.0-beta.4: real IndexedDB (tiered offline storage)

`pnpm bench:browser -- --idb --idb-records=N --samples=S` drives the built-in IndexedDB
adapter in a real Chrome — rows go to disk, the hydrate reads them back, and nothing is
swapped for an in-memory stand-in. Each configuration runs `S` timed passes, each against
its own freshly-created database (a leftover one would make hydration look instant), and the
table reports the **median** with the same `(max − min) / median` spread the Node suite
publishes. Every pass must restore exactly `N` rows and no scan row may carry a value — the
metadata-only contract of `persistence.scan()` is asserted inside the benchmark, not just in
the tests.

Hardware: **Apple M2, 8 GB RAM, macOS 27.2.1**, `HeadlessChrome/158.0.8127.108` (Chrome 158),
object payloads, `writeMode: 'immediate'`. Median of 7 passes (5 for the 100 000-row run):

| Records | writes (`set`) |      flush (commit) |                   hydrate (new cache) | scan (100 metadata rows) |
| ------: | -------------: | ------------------: | ------------------------------------: | -----------------------: |
|   1 000 |   0.4 ms ±975% |     **87.2 ms** ±6% |      **38.9 ms** ±7% — 1 000 restored |              3.8 ms ±71% |
|  10 000 |   3.0 ms ±887% |    **969.3 ms** ±6% |   **381.7 ms** ±12% — 10 000 restored |              5.4 ms ±33% |
| 100 000 |   39.9 ms ±46% | **15 105.6 ms** ±6% | **3 974.9 ms** ±4% — 100 000 restored |            978.7 ms ±15% |

How to read it:

- **Flush is the expensive, and correctly expensive, part** — a commit grows with the record
  count (~97 µs/row at 100 k), and the tight ±6% spread across all three sizes says the number
  is stable, not lucky. Writes and hydrate are percent-spread against sub-millisecond medians
  at 1 000 rows, where the spread is dominated by timer and GC noise; trust the absolute
  milliseconds there, not the percentage.
- **Hydrate is what tiered mode exists to avoid.** A non-tiered hydrate restores _every_ row
  into memory — 4 s and a capacity-sized working set at 100 000 records. The tiered hydrate
  walks the same rows as metadata only (counted in `persistence.stats().metadata`) and loads
  values on demand via `getAsync()`/`queryAsync()`, so its cost is the walk, not the restore,
  and memory stays bounded by `maxBytes` regardless of dataset size.
- **Scan pages stay flat until the namespace does not.** `scan(..., { limit: 100 })` reads
  metadata without touching a value; the jump at 100 000 is the walk of a much larger store,
  which is why reclamation (`maxDiskBytes`) and tag sweeps page in 500-row chunks instead of
  scanning the whole namespace at once.
- **Scale target.** These runs anchor the 0.5.0 target of ~1M rows / hundreds of MB for the
  tiered mode (where only metadata is walked); multi-gigabyte datasets are explicitly out of
  scope and tracked for 0.7.0.

The Node gate also grew a **tiered hot-path row**: `blaze-cache + tiered` now runs inside
`mixed-90-10` and `full-featured` (with the same `MemoryPersistence` stand-in the
persistence rows use, so the tiered _bookkeeping_ is what gets timed). On this machine's
`--quick` run the tiered row costs **266.0 vs 111.8 ns/op** on `mixed-90-10` and **349.4 vs
173.7 ns/op** on `full-featured` — roughly 2–2.4× the plain blaze row, the price of stashing
every `set` for a memory-independent flush plus resident-byte accounting. Tiered mode is
opt-in (`persistence.tiered` defaults to `false`), so that premium is paid only by callers
who turn it on; the gate exists to catch it _regressing further_, not to hold it at parity.
Its rows live in
[`baseline.node.json`](../../benchmarks/results/baseline.node.json).

## 0.5.0-rc.1 vs 0.4.0: same-machine A/B (Node and browser)

Did the 0.5.0 line — the devtools registry, the typed query engine, tiered offline storage
and a beta cycle of fixes — cost anything on the default hot path? The committed `v0.4.0`
tree (`ea159da`) was built in a temporary worktree and measured **alternately** with the
`0.5.0-rc.1` tree on the same machine: two interleaved `--quick` runs per side (A/B/A/B),
small payload, object values, capacity 10 000, Node v24.5.0 and headless Chrome 159. The
two runs on each side are pooled, so every figure below is the median of 10 recorded
batches. Raw outputs:
[`rc1-vs-040-node-040.json`](../../benchmarks/results/rc1-vs-040-node-040.json),
[`rc1-vs-040-node-rc1.json`](../../benchmarks/results/rc1-vs-040-node-rc1.json),
[`rc1-vs-040-browser-040.json`](../../benchmarks/results/rc1-vs-040-browser-040.json) and
[`rc1-vs-040-browser-rc1.json`](../../benchmarks/results/rc1-vs-040-browser-rc1.json).
Reproduce the gate with
`node scripts/compare-bench.mjs benchmarks/results/rc1-vs-040-node-rc1.json benchmarks/results/rc1-vs-040-node-040.json`
(the browser pair likewise).

**Harness parity makes the comparison honest.** `benchmarks/cache/adapters.mjs` and the
Node runner are byte-identical between the two tags; the only changes touching the shared
path are a null-check cache-creation hook (untimed — `prepare()` runs outside the timed
region) and the added `blaze-tiered` rows. The 38 matched rows are the same work in the
same wrapper.

`ns/op` (blaze rows, median of pooled samples — lower is better):

| Scenario                 | Node 0.4.0 | Node rc.1 |     Δ | Browser 0.4.0 | Browser rc.1 |     Δ |
| ------------------------ | ---------: | --------: | ----: | ------------: | -----------: | ----: |
| `fill`                   |      125.1 |     134.0 | +7.1% |         107.9 |        108.6 | +0.6% |
| `get-hit`                |       97.0 |      97.4 | +0.4% |          84.3 |         83.9 | −0.5% |
| `get-miss`               |       79.4 |      78.8 | −0.7% |          63.7 |         65.9 | +3.3% |
| `mixed-90-10`            |      111.0 |     109.9 | −0.9% |         107.0 |        109.7 | +2.6% |
| `full-featured`          |      169.5 |     175.3 | +3.4% |         191.5 |        190.4 | −0.5% |
| `ttl-churn`              |      105.9 |     105.9 | +0.1% |          84.8 |         87.7 | +3.4% |
| `eviction-pressure`      |      228.0 |     233.9 | +2.6% |         206.6 |        211.0 | +2.2% |
| `tag-invalidation-scale` |       62.4 |      61.9 | −0.7% |          52.7 |         52.6 | −0.3% |
| `persistence-flush`      |    1.59 µs |   1.62 µs | +1.8% |       1.32 µs |      1.37 µs | +3.8% |
| `hydration`              |      137.5 |     139.8 | +1.6% |         122.3 |        124.1 | +1.5% |

`persistence-flush` is per record; every other row is per op.

**Verdict: flat — no measurable hot-path cost from 0.5.0's features.**

- **Node:** every blaze scenario sits between −0.9% and +7.1%; the 28 control rows (Map,
  QuickLRU, lru-cache and their composites) moved median **+0.2%**, ranging −5.0% to
  +12.5%. The worst blaze row (`fill`, +7.1%) is inside that control drift band.
- **Browser:** blaze rows between −0.5% and +3.8%; controls median **−1.0%**, ranging
  −13.1% to +11.8%.
- **The peer-normalised gate agrees:** 38 matched rows, worst gated row **+5.7%** (Node)
  and **+11.9%** (browser), both inside the +20% threshold — `bench:ci` passes on both
  pairs.

Single-digit deltas on rows whose _untouched control_ implementations moved by up to ±12% on
the same machine are run-to-run drift, not signal. The honest claim is "**0.5.0-rc.1 costs
nothing measurable on the default hot path**" — not that it is faster or slower than
0.4.0.

**Two rows are new in rc.1:** `blaze-cache + tiered` runs in `mixed-90-10` and
`full-featured` at **260.4 / 348.5 ns/op** (Node) and **283.7 / 399.6 ns/op** (browser).
0.4.0 has no tiered mode, so there is nothing to compare them against here — that premium
is opt-in and already gated against
[`baseline.node.json`](../../benchmarks/results/baseline.node.json), as the beta.4 section
above documents.

## Framework cache stores (Node, cache-store microbenchmark only)

`pnpm bench:framework` compares the real `@tanstack/query-core` `QueryClient` store and the real
SWR cache store on point operations. This is **not** a React hook/render or fetch benchmark;
TanStack's numbers include query-key hashing and query-cache bookkeeping, and real SWR apps
also pay key serialisation. `ns/op`, capacity 10 000, 1 KB payloads:

| Scenario            | Blaze | TanStack Query |   SWR |
| ------------------- | ----: | -------------: | ----: |
| `warm-hit`          |  40.5 |          518.7 |  11.9 |
| `miss`              |  28.2 |          504.9 |  11.6 |
| `write`             | 175.3 |         1831.7 | 130.8 |
| `invalidate-by-key` | 142.7 |    1 427 377.4 | 100.0 |

These are different shapes of API doing different amounts of work, so they are **not** the
feature-equivalent table for the headline — that is the `Map`/`QuickLRU`/`lru-cache` table above.
They exist because the framework suite called for more scenarios, and because "faster than a
framework cache store" is only a claim about the store's point operations.

`Map` and `QuickLRU` baselines stay in [`benchmarks/cache/`](../../benchmarks/cache/README.md);
the framework suite is [`benchmarks/framework/`](../../benchmarks/framework/README.md). The
browser workspace is [`benchmarks/browser/`](../../benchmarks/browser/).
