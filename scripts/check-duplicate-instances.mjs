#!/usr/bin/env node
/**
 * Duplicate-instance gate — the pre-beta.2 CI check from the 0.6.0 roadmap (Stage 1 exit:
 * "one resolved `@blaze-cache/integration-core` per binding graph + symbol guard exercised",
 * and the Foundation dual-instance guard: "CI fails on duplicate resolution … `pnpm ls
 * @blaze-cache/integration-core --depth Infinity` must show one copy in each binding's
 * graph").
 *
 * Why `pnpm ls` and not `require.resolve`: every workspace package is ESM-only behind an
 * `exports` map with no `require` condition, so `createRequire(...).resolve()` fails with
 * ERR_PACKAGE_PATH_NOT_EXPORTED before it can report anything. `pnpm ls --depth Infinity
 * --json` prints the *resolved* path of every node in every workspace project's
 * dependency graph — exactly the paths pnpm's linker produced — which is the thing that
 * can silently duplicate (a registry copy in `.pnpm` beside the workspace link, an
 * example pinning a released version, a transitive dependency pulling its own copy).
 *
 * What it asserts for each guarded package:
 *
 *   1. **One realpath everywhere.** Every workspace project that resolves the package
 *      resolves the *same* real directory — so a stray registry copy fails loudly with
 *      both paths in the message instead of diverging at runtime.
 *   2. **That realpath is the workspace package** (`packages/<name>`), not a `.pnpm`
 *      store path.
 *   3. **Non-vacuous per binding.** Every workspace project that *declares* the package
 *      (as a peer or a dependency — under `packages/` or `examples/`) must actually
 *      resolve it in its own graph, exactly once. A check that passes because the
 *      binding stopped declaring — or stopped resolving — the package would be worse
 *      than no check. The examples count because a binding can have no in-`packages/`
 *      dependant at all: `@blaze-cache/solid`'s only consumer is its example, and an
 *      example pinning a released copy instead of `workspace:*` would quietly test the
 *      registry build instead of the tree under review.
 *
 * The guarded packages:
 *
 *   - `@blaze-cache/integration-core` — the symbol-guarded shared record/tag/snapshot
 *     layer. Two copies diverge kind guards and listener registries; the runtime
 *     `Symbol.for` guard in `version.ts` turns that into a throw, and this check turns it
 *     into a CI failure *before* anyone installs the package.
 *   - `@blaze-cache/react` — `@blaze-cache/next` re-exports its hooks and context types,
 *     so a second copy in the Next graph would hand a subtree a *different* React context:
 *     every hook would read nothing, with no error anywhere.
 *   - `@blaze-cache/vue` — same shape for the Vue bindings: `@blaze-cache/pinia` reads the
 *     plugin's cache through Vue's context, and two copies would split it.
 *   - `@blaze-cache/svelte` — `@blaze-cache/sveltekit` installs through this package's
 *     `setBlazeContext` as a peer. Its context key is `Symbol.for`-guarded, so two copies
 *     would still *meet* in one context — which is exactly the danger: a second copy is
 *     normally a second version, and two versions would cooperate through the same
 *     context with no error anywhere. One copy per graph keeps that impossible.
 *   - `@blaze-cache/solid` — the binding's provider is a plain Solid context created at
 *     module scope: two copies mean `<BlazeProvider>` from one and `useBlaze()` from the
 *     other, which throws "no Blaze context found" for a provider that *is* on the page —
 *     the misleading failure this check exists to prevent. Its only consumer today is
 *     `examples/solid`, so the non-vacuous leg is also what keeps that example pinned to
 *     `workspace:*` instead of quietly testing a released copy.
 *
 * Run directly (`node scripts/check-duplicate-instances.mjs`) or through
 * `pnpm check:duplicates`. Exit 0 = one copy per graph; exit 1 = a duplicate, with the
 * offending resolutions listed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The packages whose resolution must stay unique (see the header for why each). */
const GUARDED = [
  '@blaze-cache/integration-core',
  '@blaze-cache/react',
  '@blaze-cache/vue',
  '@blaze-cache/svelte',
  '@blaze-cache/solid',
];

/** Every field a `pnpm ls` node (or project) can hang dependencies off. */
const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'unsavedDependencies',
  'optionalDependencies',
  'peerDependencies',
];

/** Runs `pnpm ls --depth Infinity --json` and parses the project graph it prints. */
function loadGraph() {
  const result = spawnSync('pnpm', ['ls', '--depth', 'Infinity', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    fail([`could not run \`pnpm ls\`: ${result.error.message}`]);
  }
  if (result.status !== 0) {
    fail([
      `\`pnpm ls --depth Infinity --json\` exited with ${result.status}`,
      (result.stderr || '').trim(),
    ]);
  }
  try {
    const projects = JSON.parse(result.stdout);
    if (!Array.isArray(projects)) throw new Error('output is not an array of projects');
    return projects;
  } catch (error) {
    fail([`could not parse \`pnpm ls\` JSON: ${error.message}`]);
  }
}

/**
 * Every resolution of `pkg` across every workspace project, as
 * `{ project, resolved }` — `resolved` is the real directory the node points at, so a
 * symlinked workspace link and its target collapse to one path.
 */
function collectResolutions(projects, pkg) {
  const resolutions = [];

  const visit = (project, name, node, depth) => {
    if (!node || typeof node !== 'object' || depth > 64) return;
    if (name === pkg) {
      let resolved = typeof node.path === 'string' ? node.path : null;
      if (resolved !== null) {
        try {
          resolved = realpathSync(resolved);
        } catch {
          // A path pnpm reports but the filesystem does not have (stale link): keep the
          // reported path — it is still evidence of a second resolution.
        }
      }
      resolutions.push({ project, resolved });
    }
    for (const field of DEP_FIELDS) {
      const deps = node[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const [childName, child] of Object.entries(deps)) {
        visit(project, childName, child, depth + 1);
      }
    }
  };

  for (const project of projects) {
    for (const field of DEP_FIELDS) {
      const deps = project[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const [name, node] of Object.entries(deps)) visit(project.name, name, node, 1);
    }
  }
  return resolutions;
}

/** Workspace projects (name → directory) that declare `pkg` as a peer or a dependency. */
function declaringBindings(pkg) {
  const bindings = [];
  for (const dir of ['packages', 'examples']) {
    const base = join(repoRoot, dir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      const manifest = join(base, entry, 'package.json');
      if (!existsSync(manifest)) continue;
      const json = JSON.parse(readFileSync(manifest, 'utf8'));
      const declares =
        json.peerDependencies?.[pkg] !== undefined || json.dependencies?.[pkg] !== undefined;
      if (declares) bindings.push(json.name);
    }
  }
  return bindings;
}

function fail(problems) {
  console.error('duplicate-instance check FAILED\n');
  for (const problem of problems) console.error(`  ✖ ${problem}`);
  console.error(
    '\nExactly one resolved copy per binding graph is required — a second copy diverges\n' +
      'the symbol-guarded registries at runtime. See docs/plan/0.6.0-roadmap.md (Foundation\n' +
      'item 8, dual-instance guard).',
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------

const projects = loadGraph();
const problems = [];
const summary = [];

for (const pkg of GUARDED) {
  const shortName = pkg.replace('@blaze-cache/', '');
  const workspaceDir = join(repoRoot, 'packages', shortName);
  if (!existsSync(workspaceDir)) {
    problems.push(`${pkg}: the workspace package packages/${shortName} does not exist`);
    continue;
  }
  const expected = realpathSync(workspaceDir);

  const resolutions = collectResolutions(projects, pkg);
  if (resolutions.length === 0) {
    // Nothing resolves it: the uniqueness claim would be vacuously true, which is the
    // failure mode this gate exists to prevent.
    problems.push(
      `${pkg}: no workspace project resolves it at all — nothing to deduplicate, which ` +
        `means the graph under test no longer exercises the package`,
    );
    continue;
  }

  const distinct = new Set(resolutions.map((r) => r.resolved));
  if (distinct.size > 1) {
    const detail = [...distinct]
      .map((path) => {
        const projectsHere = [
          ...new Set(resolutions.filter((r) => r.resolved === path).map((r) => r.project)),
        ];
        return `${path} (in ${projectsHere.join(', ')})`;
      })
      .join('\n      vs ');
    problems.push(`${pkg} resolves to ${distinct.size} different copies:\n      ${detail}`);
  }

  for (const path of distinct) {
    if (path !== expected) {
      problems.push(
        `${pkg} resolves to ${path}, not the workspace package at ${expected} — a ` +
          `registry copy is being installed beside the workspace link`,
      );
    }
  }

  // Non-vacuous: each declaring binding must resolve it, exactly once, to the workspace.
  const bindings = declaringBindings(pkg);
  if (bindings.length === 0) {
    problems.push(
      `${pkg}: no workspace package or example declares it — the per-binding assertion ` +
        `below would never run`,
    );
  }
  for (const binding of bindings) {
    const inBinding = resolutions.filter((r) => r.project === binding);
    if (inBinding.length === 0) {
      problems.push(
        `${binding} declares ${pkg} but its dependency graph does not resolve it — the ` +
          `binding would fail at runtime while this check still passed`,
      );
      continue;
    }
    const bindingPaths = new Set(inBinding.map((r) => r.resolved));
    if (bindingPaths.size !== 1 || !bindingPaths.has(expected)) {
      problems.push(
        `${binding} resolves ${pkg} to ${[...bindingPaths].join(', ') || '(nothing)'} — ` +
          `exactly one copy (${expected}) is required in every binding graph`,
      );
    }
  }

  summary.push(
    `${pkg}: ${resolutions.length} resolution(s) in ${projects.length} projects → ` +
      `1 copy (${expected})` +
      (bindings.length > 0 ? `; binding graphs checked: ${bindings.join(', ')}` : ''),
  );
}

if (problems.length > 0) fail(problems);

console.log('duplicate-instance check passed');
for (const line of summary) console.log(`  ✔ ${line}`);
