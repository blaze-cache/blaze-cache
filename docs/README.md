# Blaze Cache — Documentation

This folder holds project-level documents, grouped by category. Package-level API docs
live in each package's own `README.md`, and the main entry point is the
[root README](../README.md). The root [Code of Conduct](../CODE_OF_CONDUCT.md) governs all
community participation.

## Folder structure

```text
docs/
├── README.md                                   # this index
├── assets/
│   └── blaze-cache-logo.png                    # project logo
├── benchmarks/
│   └── RESULTS.md                              # published benchmark results (version A/Bs vs the previous release)
├── guides/
│   └── devtools.md                             # in-app panel, headless hook, actions and paging
├── plan/
│   ├── 0.4.0-roadmap.md                        # 0.4.0 release plan (staged under 0.4.0-beta.3)
│   ├── 0.5.0-roadmap.md                        # 0.5.0 devtools + large-data core plan (beta → beta.4 → rc.1)
│   ├── 0.6.0-roadmap.md                        # 0.6.0 framework bindings plan (beta → beta.5 → rc.1)
│   ├── 0.7.0-roadmap.md                        # 0.7.0 streaming scale + wave-2 framework plan (beta → beta.7 → rc.1)
│   └── 0.8.0-roadmap.md                        # 0.8.0 platform upgrades + browser extension + wave-3 plan (beta → beta.5 → rc.1)
└── security/
    └── security-assessment-2026-11-20.md       # vulnerability assessment of 0.4.0-beta.2
```

## Documents

| Category   | Document                                                               | Version / date                                   | Description                                                                                                                                                                                                                                                                |
| ---------- | ---------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan       | [0.4.0 Roadmap](plan/0.4.0-roadmap.md)                                 | Target `0.4.0`, staged under `0.4.0-beta.3`      | Planned 0.4.0 changes: benchmarks, hybrid/zero-copy memory, multi-tab sync and a final data-driven speed-optimization stage, with stage sequence and acceptance criteria.                                                                                                  |
| Plan       | [0.5.0 Roadmap](plan/0.5.0-roadmap.md)                                 | Target `0.5.0`, beta → `beta.4` → `rc.1`         | Planned devtools packages plus the indexed query API and opt-in tiered offline storage: staged feature freeze, scope valve, browser tests, final-test matrix.                                                                                                              |
| Plan       | [0.6.0 Roadmap](plan/0.6.0-roadmap.md)                                 | Target `0.6.0`, beta → `beta.5` → `rc.1`         | Planned shared integration core + conformance harness and direct bindings for React, Next.js, Vue/Pinia, Svelte/SvelteKit and SolidJS, with SSR safety and droppable gates.                                                                                                |
| Plan       | [0.7.0 Roadmap](plan/0.7.0-roadmap.md)                                 | Target `0.7.0`, beta → `beta.7` → `rc.1`         | Planned multi-GB streaming hydration and compaction, `react-query`/`swr` consolidation onto the shared core, and bindings for Nuxt, SolidStart, Astro, Angular and Qwik, with scale gates and droppable families.                                                          |
| Plan       | [0.8.0 Roadmap](plan/0.8.0-roadmap.md)                                 | Target `0.8.0`, beta → `beta.5` → `rc.1`         | Planned platform upgrades (Playwright 1.66 browsers, Node `>=22` floor, wasm-pack 0.15.1, pnpm 12), the Chrome/Firefox devtools browser extension reusing `devtools-react` through the transport seam, and bindings for React Native, Ember and Lit, with droppable gates. |
| Security   | [Vulnerability Assessment](security/security-assessment-2026-11-20.md) | 2026-11-20, `0.4.0-beta.2`                       | Dependency, secret, CI/CD, Wasm memory-safety and application-design review with findings and status.                                                                                                                                                                      |
| Benchmarks | [Published Results](benchmarks/RESULTS.md)                             | Latest A/B: `0.5.0-rc.1` vs `0.4.0` (2026-12-10) | Version A/Bs only — each release measured against the previous one on the same machine (never against other libraries), plus Node + browser matrices, raw JSON, methodology and the boundary-cost caveat.                                                                  |
| Guide      | [Devtools](guides/devtools.md)                                         | `0.5.0-beta.2`                                   | In-app React panel, headless hook, action list, production gate and metadata paging.                                                                                                                                                                                       |
| Assets     | [Blaze Cache logo](assets/blaze-cache-logo.png)                        | —                                                | Used by the root README and package READMEs.                                                                                                                                                                                                                               |

## Conventions

- Group documents into category folders: `plan/`, `security/`, `assets/`, and add new
  folders as new categories appear (for example, `architecture/`).
- Name planning documents after the release they target (for example,
  `plan/0.4.0-roadmap.md`).
- Name dated assessments `security/security-assessment-YYYY-MM-DD.md`.
- Record the baseline version and target version in the document header.
- Link new documents from this index in the same change that adds them.
