import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'bills.css'), 'utf8');

// iOS always shows focus on text fields; the global 3px box outline looked heavy
// on the big bill title, so that one field shows focus as a thicker blue underline.
test('the bill title shows focus as an underline, not a box', () => {
  const rule = css.match(/\.bill-title:focus-visible\s*\{([^}]*)\}/);
  expect(rule).not.toBeNull();
  const body = rule![1];
  expect(body).toMatch(/outline:\s*none/);
  expect(body).toMatch(/border-bottom:\s*2px solid var\(--focus\)/);
});
