# Devtools Threat Model

**Date:** 2026-12-02
**Target:** `@blaze-cache/devtools` + `@blaze-cache/devtools-react` @ `0.5.0-beta.3`
**Scope:** the in-app devtools panel, its headless store, and the cross-tab aggregation
channel. The core cache's threat surface is covered by
[`security-assessment-2026-11-20.md`](./security-assessment-2026-11-20.md); this document
covers the inspector that _reads_ the cache.

---

## 1. What the panel is

An optional, in-page inspector over a running `@blaze-cache/core` instance. It attaches a
single event listener per cache, keeps a bounded ring buffer of recent events, and
renders snapshots of cache state. It is shipped disabled in production builds (§5) and
makes no network connections of any kind (§4).

The threat question a panel raises is simple: **an inspector that can read your cache is
a reader of your most interesting data.** Everything below exists to bound what it can
read, where that reading can go, and who can turn it on.

## 2. What the panel sees

| Surface               | Carries                                                            | Never carries                                           |
| --------------------- | ------------------------------------------------------------------ | ------------------------------------------------------- |
| Snapshot entries      | key (redacted per §3), size, expiry, TTL, type/shape summary       | live value references                                   |
| Event feed            | event type, key (redacted), timestamp, tab/client id               | values — `DevtoolsEvent` has no value field             |
| Overview/persistence  | `CacheStats`, `PersistenceStats` counters                          | keys or values                                          |
| Cross-tab `tab-state` | metadata + summaries (§6)                                          | raw values — every message is interpretable without one |
| **Edit** dialog       | the raw value — **only after an explicit user click** on one entry | anything read proactively at attach time                |

Three structural rules produce that table:

1. **Summaries, not values, by default.** `valueMode` defaults to `'summary'`: a bounded,
   type-describing tree built by `summarize()` (`packages/devtools/src/summarizer.ts`),
   which never throws into the host app and describes hostile/cyclic values defensively.
   `'none'` replaces values with a redaction marker outright.
2. **`'full'` is an explicit opt-in that returns clones, never live references.**
   `summarize()` runs `structuredClone`; a value that cannot be cloned (functions, DOM
   nodes) degrades to a defensive description rather than leaking the reference. The
   React store **never attaches with `valueMode: 'full'`** — panel entries are summaries
   no matter what the cache was configured with; the raw-value read behind "Edit" is a
   per-entry, user-initiated action.
3. **The event feed has no value field at all.** `DevtoolsEvent` is
   `{ type, key?, ts, tabId, clientId }` — a value cannot leak through a channel that
   has no slot for it.

## 3. Key redaction

Keys are matched against `REDACT_KEY_PATTERNS` from `@blaze-cache/core/shared`
(deny-by-default, shared with server snapshots and framework bindings so every consumer
applies one policy):

```
authorization, token, cookie, credential, password, passwd, secret, api[-_]?key, session
```

Matching keys render as `[redacted]`. The pattern list is frozen, `redactKey()` is
fence-post safe against hostile input (a caller-supplied pattern cannot be made to
alternate between calls or throw), and `attach({ redactKeys })` can only _extend_ the
list — the defaults are not removed by passing options.

## 4. No network, no eval — enforced, not asserted

**Claim:** the devtools packages open no connections and evaluate no strings. All
cross-instance/cross-tab communication is `BroadcastChannel` (§6); the optional
`PostMessageTransport` is a `postMessage`-shaped abstraction for a peer _already inside
the page's trust boundary_ (a browser extension port), not an outbound sink.

**Enforcement:** `scripts/check-devtools-privacy.mjs`, run in CI on every push and PR
(`pnpm test:privacy`, wired into `.github/workflows/js.yml` right after install), fails
the build if any shipped source in `packages/devtools/src` or
`packages/devtools-react/src` contains:

- a `console.*` call carrying anything but a literal, non-interpolated string (or no
  arguments) — a raw value, key, or URL-bearing error cannot be logged;
- a network sink (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`);
- an eval-style sink (`eval`, `new Function`, string-argument `setTimeout`/`setInterval`).

Comments are blanked before matching (prose may mention `fetch(`), but **string and
template contents are scanned** — a string is exactly where a smuggled sink would hide.
The checker ships with its own `node:test` suite (`check-devtools-privacy.test.mjs`,
12 cases) covering every rule's positive/negative fixtures plus comment, regex-literal
and template-`${}` edge cases, so the gate itself cannot silently rot. Tests and
examples are out of scope — only shipped sources are guarded; tests may log freely.

This is CSP-friendly by construction: no inline script, no `eval`, no connections — the
panel adds no CSP exceptions beyond what the host app already allows.

## 5. Production gate

`isDevtoolsEnabled()` (`packages/devtools-react/src/enabled.ts`) resolves whether the
panel may run:

- an explicit `enabled` prop always wins (the documented escape hatch);
- otherwise a Vite **production build turns it off** (`import.meta.env.PROD`);
- outside a bundler there is no `PROD` flag, so it defaults on (a Node test or a plain
  page is not a production app).

The store uses the same answer _before_ attaching its listener, so a disabled panel does
not even subscribe — the zero-cost guarantee applies: no consumer, no listener, no
snapshot work.

## 6. Cross-tab aggregation

- One `BroadcastChannel` per namespace: `blaze-cache:devtools:${namespace}`. No
  `localStorage`, no cookies, no workers, no sockets.
- Envelopes are typed and validated at the boundary (`protocol.ts`): protocol version,
  tab id, kind, payload. Unknown/malformed messages are dropped.
- **Every cross-tab message is interpretable without a value**: `tab-state` carries
  metadata and summaries only; actions carry redacted keys; snapshots cross the same
  summarization path as local ones. A tab you did not intend to share cannot exfiltrate
  raw cache contents through aggregation.
- Ordering uses `HlcOrder` (hybrid logical clock from `@blaze-cache/core`), so a stale
  action is dropped rather than replayed out of order.
- `maxTabs` (default 8) bounds how many peers are tracked; ids beyond it are remembered
  only to keep the "N more tabs" note honest — the feed itself is capped per handle
  (`maxEvents`, default 500, hard ceiling 100 000).

## 7. Dependency posture

Verified for this release:

- `pnpm audit --audit-level high` → _No known vulnerabilities found_ (npm advisory DB);
- `cargo audit` / RustSec → clean (RustSec advisory DB).

Both run in CI on schedule and on change
([`.github/workflows/security.yml`](../../.github/workflows/security.yml)); the devtools
packages add **no runtime dependencies** beyond React (peer) and `@blaze-cache/core`.

## 8. Residual risks (accepted, documented)

| Risk                                                    | Why accepted                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Same-origin page script can read anything the panel can | Same-origin policy already grants this; the panel adds no new privilege      |
| `valueMode: 'full'` via the headless API                | Explicit, documented opt-in for a consumer's own inspector; returns clones   |
| A user clicks **Edit** on an entry                      | Deliberate, per-entry, local-only display — never automatic, never networked |
| Extension transport (`PostMessageTransport`)            | Only constructed when the host app passes a peer; not reachable by default   |

## 9. Verification

```sh
pnpm test:privacy    # the three rules + the gate's own tests
pnpm audit --audit-level high
```

Cross-references: [vulnerability assessment](./security-assessment-2026-11-20.md) ·
[devtools guide](../guides/devtools.md) ·
[0.5.0 roadmap, item 4](../plan/0.5.0-roadmap.md)
