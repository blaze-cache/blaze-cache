#!/usr/bin/env node
/**
 * Grep-enforced privacy rules for the devtools packages (0.5.0-beta.3, item 4).
 *
 * The devtools privacy story was previously redaction-by-review: the summarizer, the key
 * patterns and the store's "never attach with valueMode full" convention were all things
 * a future change could quietly undo. This script turns three of those conventions into
 * a build failure:
 *
 *   1. `raw-value-console` — a `console.*` call in the devtools packages' `src` may
 *      only carry literal, non-interpolated strings (and no arguments at all). Anything
 *      else could print a raw value, a key, or an error carrying a URL.
 *   2. `network-sink`     — no `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` or
 *      `sendBeacon`: the panel makes no network calls, so none can be introduced.
 *   3. `eval-sink`        — no `eval`, no `new Function`, and no string-argument
 *      `setTimeout`/`setInterval` (the indirect-eval "inline script" sinks).
 *
 * Scope is the shipped sources (`packages/devtools/src`, `packages/devtools-react/src`):
 * tests and examples are not shipped and may log freely. Comments are blanked before
 * matching, so prose that merely *mentions* `fetch(` is not a violation — but a string
 * literal is, because a string is exactly where a smuggled `fetch(` would hide.
 *
 * Run directly (`node scripts/check-devtools-privacy.mjs`) or through `pnpm test:privacy`.
 * The checker itself is covered by `scripts/check-devtools-privacy.test.mjs` — a gate
 * that cannot fail is worse than no gate, because it looks like coverage.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '..');

/** The shipped source trees this script guards. */
const SCANNED_DIRS = ['packages/devtools/src', 'packages/devtools-react/src'];

/** Network sinks — the panel's cross-tab channel is `BroadcastChannel`, never these. */
const NETWORK_SINKS = [
  { pattern: /\bfetch\s*\(/g, name: 'fetch' },
  { pattern: /\bXMLHttpRequest\b/g, name: 'XMLHttpRequest' },
  { pattern: /\bWebSocket\b/g, name: 'WebSocket' },
  { pattern: /\bEventSource\b/g, name: 'EventSource' },
  { pattern: /\bsendBeacon\b/g, name: 'sendBeacon' },
];

/** Eval-style sinks, including the indirect `setTimeout('…')` form. */
const EVAL_SINKS = [
  { pattern: /\beval\s*\(/g, name: 'eval' },
  { pattern: /\bnew\s+Function\s*\(/g, name: 'new Function' },
];

/** Words after which a `/` opens a regex, not a division. */
const REGEX_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

/**
 * Blanks `//` and block comments (preserving offsets and line breaks) so prose that
 * merely mentions a sink cannot fail the check. Strings and templates are copied
 * verbatim — their contents are exactly what rule 1 and the timer check inspect.
 *
 * Regex literals get the standard lookahead: a `/` that follows an operator, `(`, `,`,
 * `=`, a line start, or a keyword like `return` opens a regex, so `/https:\/\//` is
 * never mistaken for a line comment.
 */
export function stripComments(src) {
  const REGEX_PRECEDERS = new Set([
    '(',
    ',',
    '=',
    ':',
    '!',
    '&',
    '|',
    '?',
    '{',
    '}',
    ';',
    '+',
    '-',
    '*',
    '%',
    '~',
    '^',
    '<',
    '>',
    '\n',
  ]);
  let out = '';
  let i = 0;
  const n = src.length;
  /** `code` frames may sit inside a template's `${…}`; `depth` counts their braces. */
  const stack = [{ type: 'code', depth: 0 }];

  /** The significant character (and word, if any) that precedes position `out.length`. */
  const previousSignificant = () => {
    let j = out.length - 1;
    while (j >= 0 && (out[j] === ' ' || out[j] === '\n' || out[j] === '\t')) j -= 1;
    if (j < 0) return { char: '\n', word: '' };
    if (/\w/.test(out[j])) {
      let k = j;
      while (k >= 0 && /\w/.test(out[k])) k -= 1;
      return { char: out[j], word: out.slice(k + 1, j + 1) };
    }
    return { char: out[j], word: '' };
  };

  while (i < n) {
    const c = src[i];
    const frame = stack[stack.length - 1];

    if (c === '\\' && i + 1 < n) {
      out += src.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (frame.type === 'code') {
      if (c === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') {
          out += ' ';
          i += 1;
        }
        continue;
      }
      if (c === '/' && src[i + 1] === '*') {
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
          out += src[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
        out += '  ';
        i += 2;
        continue;
      }
      const previous = previousSignificant();
      const regexAllowed =
        REGEX_PRECEDERS.has(previous.char) ||
        (previous.word !== '' && REGEX_KEYWORDS.has(previous.word));
      if (c === '/' && regexAllowed) {
        // Regex literal: copy verbatim until the unescaped delimiter (char classes may
        // contain `/`, which does not close the literal).
        let inClass = false;
        out += c;
        i += 1;
        while (i < n) {
          const r = src[i];
          if (r === '\\') {
            out += src.slice(i, i + 2);
            i += 2;
            continue;
          }
          if (r === '[') inClass = true;
          else if (r === ']') inClass = false;
          else if (r === '/' && !inClass) {
            out += r;
            i += 1;
            break;
          } else if (r === '\n') {
            break; // unterminated regex — bail out; matching simply won't hit it
          }
          out += r;
          i += 1;
        }
        continue;
      }
      if (c === "'" || c === '"') {
        const quote = c;
        out += c;
        i += 1;
        while (i < n && src[i] !== quote) {
          if (src[i] === '\\') {
            out += src.slice(i, i + 2);
            i += 2;
            continue;
          }
          out += src[i];
          i += 1;
        }
        if (i < n) {
          out += src[i];
          i += 1;
        }
        continue;
      }
    }

    if (c === '`') {
      if (frame.type === 'template') {
        stack.pop();
      } else {
        stack.push({ type: 'template', depth: 0 });
      }
      out += c;
      i += 1;
      continue;
    }
    if (frame.type === 'code' && frame.depth > 0 && c === '}') {
      frame.depth -= 1;
      out += c;
      i += 1;
      continue;
    }
    if (frame.type === 'code' && frame.depth === 0 && c === '}' && stack.length > 1) {
      stack.pop(); // closes a `${…}` — back to the enclosing template's raw part
      out += c;
      i += 1;
      continue;
    }
    if (frame.type === 'template' && c === '$' && src[i + 1] === '{') {
      stack.push({ type: 'code', depth: 0 });
      out += '${';
      i += 2;
      continue;
    }
    if (frame.type === 'code' && c === '{' && stack.length > 1) {
      frame.depth += 1;
      out += c;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** One-based line number of `index` in `src`. */
function lineOf(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src[i] === '\n') line += 1;
  }
  return line;
}

/**
 * Extracts the argument text of the call whose `(` is at `open` (index into `code`),
 * respecting nested brackets and string literals. Returns `{ args, end }` where `end` is
 * the index after the matching `)`. Depth counts brackets opened *after* the call's own.
 */
function readCallArgs(code, open) {
  let depth = 0;
  let i = open + 1;
  let argStart = i;
  const args = [];
  let inString = null;
  while (i < code.length) {
    const c = code[i];
    if (inString !== null) {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === inString) inString = null;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      inString = c;
      i += 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth += 1;
    } else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) {
        const text = code.slice(argStart, i).trim();
        if (text !== '' || args.length > 0) args.push(text);
        return { args, end: i + 1 };
      }
      depth -= 1;
    } else if (c === ',' && depth === 0) {
      args.push(code.slice(argStart, i).trim());
      argStart = i + 1;
    }
    i += 1;
  }
  return { args, end: code.length };
}

const isStringLiteral = (arg) =>
  /^'(?:[^'\\]|\\.)*'$/.test(arg) ||
  /^"(?:[^"\\]|\\.)*"$/.test(arg) ||
  // A template is literal only when it interpolates nothing.
  (/^`(?:[^`\\]|\\.)*`$/.test(arg) && !arg.includes('${'));

/**
 * The three rules, evaluated against one source file's text.
 * Returns `[{ rule, line, text }]` — empty when the file passes.
 */
export function checkSource(source) {
  const code = stripComments(source);
  const violations = [];

  // Rule 1: console.* with a non-literal argument (or none at all — nothing leaks).
  const consoleRe = /\bconsole\s*\.\s*\w+\s*\(/g;
  for (let m = consoleRe.exec(code); m !== null; m = consoleRe.exec(code)) {
    const open = m.index + m[0].length - 1;
    const { args, end } = readCallArgs(code, open);
    const bad = args.filter((arg) => !isStringLiteral(arg));
    if (bad.length > 0) {
      violations.push({
        rule: 'raw-value-console',
        line: lineOf(code, m.index),
        text: `console call carries a non-literal argument (${bad[0].slice(0, 40)}…)`,
      });
    }
    consoleRe.lastIndex = end;
  }

  // Rule 2: network sinks anywhere outside comments.
  for (const { pattern, name } of NETWORK_SINKS) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(code); m !== null; m = pattern.exec(code)) {
      violations.push({
        rule: 'network-sink',
        line: lineOf(code, m.index),
        text: `network sink \`${name}\` — the devtools packages must not open connections`,
      });
    }
  }

  // Rule 3: eval-style sinks, plus string-argument timers (indirect eval).
  for (const { pattern, name } of EVAL_SINKS) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(code); m !== null; m = pattern.exec(code)) {
      violations.push({
        rule: 'eval-sink',
        line: lineOf(code, m.index),
        text: `eval-style sink \`${name}\``,
      });
    }
  }
  const timerRe = /\b(setTimeout|setInterval)\s*\(/g;
  for (let m = timerRe.exec(code); m !== null; m = timerRe.exec(code)) {
    const open = m.index + m[0].length - 1;
    const { args, end } = readCallArgs(code, open);
    const first = args[0] ?? '';
    if (first.startsWith("'") || first.startsWith('"') || first.startsWith('`')) {
      violations.push({
        rule: 'eval-sink',
        line: lineOf(code, m.index),
        text: `\`${m[1]}(…)\` with a string argument is an inline-script sink`,
      });
    }
    timerRe.lastIndex = end;
  }

  return violations;
}

/** Every `.ts`/`.tsx` file under one directory (recursive). */
function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(path);
  }
  return out;
}

/** Runs the three rules over the shipped sources. Returns violations with `file`. */
export function scanTree(root = REPO) {
  const violations = [];
  let files = 0;
  for (const relative of SCANNED_DIRS) {
    for (const file of sourceFiles(join(root, relative))) {
      files += 1;
      for (const violation of checkSource(readFileSync(file, 'utf8'))) {
        violations.push({ file: file.slice(root.length + 1), ...violation });
      }
    }
  }
  return { violations, files };
}

function main() {
  const { violations, files } = scanTree();
  if (violations.length > 0) {
    process.stderr.write('devtools privacy check FAILED\n');
    for (const violation of violations) {
      process.stderr.write(
        `  ${violation.file}:${violation.line}  [${violation.rule}] ${violation.text}\n`,
      );
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `devtools privacy check passed — ${files} files, no raw-value console, no network sinks, no eval sinks\n`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
