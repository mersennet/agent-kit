import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDocs, searchPages } from '../../src/docs.ts';
import { cleanText, hasUntrusted } from '../../src/text.ts';

const SITE = 'https://docs.example';
const full = `# All

---
source: ${SITE}/a/order-book/
---

import X from 'y';

Intro text.

## Price scale

The chain price is the USD price times the scale.

\`\`\`bash
# not a heading
import this stays
\`\`\`

---
source: ${SITE}/b/faucet/
---

Get test tokens here.

### Limits
One claim an hour.
`;

test('the one-file docs split into pages and sections', () => {
  const pages = parseDocs(full, SITE);
  assert.deepEqual(pages.map((p) => p.path), ['/a/order-book/', '/b/faucet/']);
  assert.deepEqual(pages[0]!.sections.map((s) => s.heading), ['Order book', 'Price scale']);
  assert.ok(!pages[0]!.text.includes("import X from"));
  assert.ok(pages[0]!.text.includes('import this stays'));
});

test('search finds the section that is about the words', () => {
  const pages = parseDocs(full, SITE);
  assert.equal(searchPages(pages, 'price scale', 3)[0]!.section, 'Price scale');
  assert.equal(searchPages(pages, 'faucet claim', 3)[0]!.page, '/b/faucet/');
  assert.deepEqual(searchPages(pages, 'zzzz', 3), []);
  assert.deepEqual(searchPages(pages, '!!', 3), []);
});

test('text of users: control and direction characters are removed, length is bounded', () => {
  assert.equal(cleanText('A\u0000B\u200b\u202eC\n\nD'), 'ABCD');
  assert.equal(cleanText('x'.repeat(100), 10), 'xxxxxxxxxx...');
  assert.equal(cleanText(null), '');
  assert.ok(hasUntrusted({ a: [{ b_untrusted: 'x' }] }));
  assert.ok(!hasUntrusted({ a: 1, b: ['x'] }));
});
