/**
 * Tests for the devtools privacy gate (`check-devtools-privacy.mjs`).
 *
 * A grep-check that cannot fail is worse than no check: it looks like coverage while a
 * raw-value `console.log` ships. These fixtures pin each rule — what must fail, what must
 * not — plus the two structural traps (comment prose and regex literals) that would make
 * the checker cry wolf or go blind.
 *
 *   node --test scripts/check-devtools-privacy.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkSource, scanTree, stripComments } from './check-devtools-privacy.mjs';

const rules = (source) => checkSource(source).map((violation) => violation.rule);

describe('raw-value console rule', () => {
  it('fails any console call that could carry a value', () => {
    assert.deepEqual(rules('console.log(value);'), ['raw-value-console']);
    assert.deepEqual(rules('console.error(error);'), ['raw-value-console']);
    assert.deepEqual(rules("console.warn('key:', key);"), ['raw-value-console']);
    assert.deepEqual(rules('console.log(`v=${value}`);'), ['raw-value-console']);
    assert.deepEqual(rules('console.log(`ok`, String(a));'), ['raw-value-console']);
    assert.deepEqual(rules('console.table(rows);'), ['raw-value-console']);
  });

  it('allows literal-only calls and empty ones', () => {
    assert.deepEqual(rules("console.info('attached');"), []);
    assert.deepEqual(rules('console.warn(`lit`);'), []);
    assert.deepEqual(rules("console.debug('a', 'b');"), []);
    assert.deepEqual(rules('console.trace();'), []);
  });

  it('reports the line of the offending call', () => {
    const [violation] = checkSource('const x = 1;\nconsole.log(x);\n');
    assert.equal(violation.line, 2);
    assert.equal(violation.rule, 'raw-value-console');
  });
});

describe('network sink rule', () => {
  it('fails every network primitive', () => {
    for (const source of [
      'await fetch(url);',
      'const r = new XMLHttpRequest();',
      'new WebSocket(url);',
      'new EventSource(url);',
      'navigator.sendBeacon(url, body);',
    ]) {
      assert.deepEqual(rules(source), ['network-sink'], source);
    }
  });

  it('ignores prose in comments but not the same text in a string', () => {
    assert.deepEqual(rules('// we never fetch(url) here'), []);
    assert.deepEqual(rules('/* new WebSocket(url) */'), []);
    assert.deepEqual(rules("const hint = 'fetch(url)';"), ['network-sink']);
  });
});

describe('eval sink rule', () => {
  it('fails eval, new Function and string-argument timers', () => {
    assert.deepEqual(rules('eval(code);'), ['eval-sink']);
    assert.deepEqual(rules('const f = new Function(a);'), ['eval-sink']);
    assert.deepEqual(rules("setTimeout('doIt()', 0);"), ['eval-sink']);
    assert.deepEqual(rules('setInterval(`doIt()`);'), ['eval-sink']);
  });

  it('allows the idiomatic function forms', () => {
    assert.deepEqual(rules('setTimeout(fn, 0);'), []);
    assert.deepEqual(rules('setInterval(() => tick(), 1000);'), []);
    assert.deepEqual(rules('queueMicrotask(fn);'), []);
  });
});

describe('comment and regex handling', () => {
  it('blanking comments preserves offsets and line breaks', () => {
    const source = 'a // gone\n/* block\n */ b';
    const stripped = stripComments(source);
    assert.equal(stripped.length, source.length);
    assert.equal(stripped.split('\n').length, source.split('\n').length);
    assert.doesNotMatch(stripped, /gone|block/);
  });

  it('a regex literal is not mistaken for a line comment', () => {
    // If `/https:\/\//` were read as a comment, everything after it — including the
    // fetch below — would be blanked and the violation silently missed.
    const source = 'const ok = /https:\\/\\//.test(url);\nfetch(url);';
    assert.deepEqual(rules(source), ['network-sink']);
  });

  it('a regex after a keyword is not mistaken for division', () => {
    assert.deepEqual(rules('return /token/i.test(key) ? 1 : 0;'), []);
  });

  it('scans template raw text like a string, and its expressions as code', () => {
    assert.deepEqual(rules('const s = `see fetch(url) for details`;'), ['network-sink']);
    // The `${…}` expression is real code and must still be checked.
    assert.deepEqual(rules('const s = `x${fetch(url)}`;'), ['network-sink']);
  });
});

describe('scanTree', () => {
  it('scans the real shipped sources and passes them', () => {
    const { violations, files } = scanTree();
    // files > 0 guards the vacuous pass: a renamed directory must fail, not scan nothing.
    assert.ok(files >= 15, `expected the devtools sources, scanned ${files} files`);
    assert.deepEqual(violations, []);
  });
});
