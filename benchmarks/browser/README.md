# Browser benchmark workspace

Runs the **same** ten scenarios, five payload sizes and two value representations as
[`../cache/`](../cache/README.md), but in a real browser — so the Wasm boundary crossing is
measured in the deployment target rather than in Node. Node suites remain the CI regression
gate; these numbers are published for trust in
[`docs/benchmarks/RESULTS.md`](../../docs/benchmarks/RESULTS.md).

## Run

From the repo root (the wasm and core must be built first):

```sh
pnpm bench:browser                       # full table, small/object
pnpm bench:browser -- --payload=large --payload-kind=bytes
pnpm bench:browser -- --matrix --out=benchmarks/results/browser-matrix-object.json
pnpm bench:browser -- --quick --json
```

Real IndexedDB flush/hydration scenarios (0.5.0-beta.2) use the built-in adapter rather
than in-memory rows, so their numbers are labelled separately:

```sh
pnpm bench:browser -- --idb --idb-records=10000
pnpm bench:browser -- --idb --payload-kind=bytes --out=benchmarks/results/browser-idb.json
```

Each run uses a fresh database and deletes it afterwards. It reports set time, flush commit
time, hydration time into a second cache, restored count and the time to scan 100 metadata
rows (with a check that no scan row carried a value). Publish these with hardware, adapter
and spread in `docs/benchmarks/RESULTS.md` at beta.4 — not before.

`runner.mjs` starts a Vite dev server, launches headless Chrome through `playwright-core`, waits
for the page to expose the benchmark entry points, calls them with `page.evaluate`, and prints
the same table/JSON shape as the Node CLI. Set `BLAZE_CHROME_PATH` if Chrome lives somewhere
other than the platform default.

## Devtools overhead (`--devtools`)

`--devtools` mounts the real `@blaze-cache/devtools-react` panel (open, single-tab defaults)
against the blaze caches the registry creates — one at a time, swapping as each adapter is
built — and stamps the run `panel attached`. Rival stores have no event bus, so they are
never observed and double as the control group for the comparison. The devtools packages
must be built first (`pnpm build`), and the flag does not combine with `--idb`.

Run the same command with and without the flag on the same machine; the attached-vs-detached
delta is published in [`docs/benchmarks/RESULTS.md`](../../docs/benchmarks/RESULTS.md):

```sh
pnpm bench:browser -- --out=benchmarks/results/devtools-detached.json
pnpm bench:browser -- --devtools --out=benchmarks/results/devtools-attached.json
```

## Layout

| File                        | Role                                                                           |
| --------------------------- | ------------------------------------------------------------------------------ |
| `index.html`, `src/main.js` | the page; exposes the shared harness and the browser adapter registry          |
| `src/devtools.js`           | the `--devtools` mount: the real panel, imported only for attached runs        |
| `vite.config.js`            | serves `../cache/` shared modules and emits the wasm asset as an HTTP resource |
| `runner.mjs`                | Vite + Playwright driver, CLI, table/JSON rendering                            |
| `test/modules.test.mjs`     | asserts the shared modules contain no `node:` imports                          |

The adapters come from `../cache/adapters.browser.mjs`: identical store implementations to the
Node suite (`../cache/stores.mjs`), with blaze left to fetch its own `.wasm` asset through the
package's default `wasmUrl`. Browser clocks are coarser than Node's; calibration keeps the timed
batches well above the clock resolution, but read the spread column before quoting a gap.
