import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

// Apple's minimum tap area is 44 x 44 px. Where a control looks smaller on
// purpose (a 40px day circle, a 36px toggle), an invisible ::before extends the
// area it answers to without changing how it looks.
const src = join(import.meta.dirname, '..');
const css = (file: string) => readFileSync(join(src, file), 'utf8');
const rule = (text: string, selector: string) => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = text.match(new RegExp(`(^|\\n)${esc}\\s*\\{([^}]*)\\}`));
  return m ? m[2] : null;
};
const px = (body: string, prop: string) => {
  const m = body.match(new RegExp(`(^|;|\\s)${prop}:\\s*(-?\\d+)px`));
  return m ? Number(m[2]) : null;
};

describe('tap areas reach 44px', () => {
  const home = css('home/home.css');
  const ui = css('ui/ui.css');
  const pay = css('bills/pay.css');
  const bills = css('bills/bills.css');
  const history = css('bills/history.css');

  test.each([
    ['month arrows (36 wide)', home, '.month button::before', 'inset', '0 -4px'],
    ['toggle buttons (36 tall)', home, '.seg button::before', 'inset', '-4px 0'],
    ['calendar days (40 x 40)', home, 'button.day::before', 'inset', '-2px'],
    ['reminder switches (28 tall)', ui, '.switch::before', 'inset', '-8px 0'],
    ['scope toggle on New bill (36 tall)', bills, '.new-bill-seg button::before', 'inset', '-4px 0'],
    ['bill name link on the pay sheet', pay, '.pay-title::before', 'inset', '-12px -4px'],
  ])('%s: an invisible ::before widens the target', (_name, text, selector, prop, value) => {
    const body = rule(text, selector);
    expect(body, selector).not.toBeNull();
    expect(body).toMatch(/content:\s*''/);
    expect(body).toMatch(/position:\s*absolute/);
    expect(body).toMatch(new RegExp(`${prop}:\\s*${value.replace(/[-]/g, '\\-')}\\s*;`));
  });

  test.each([
    ['quiet text buttons', pay, '.pay-link-button'],
    ['the pay sheet date', pay, '.pay-date'],
    ['Archive bill', history, '.edit-archive-button'],
  ])('%s: at least 44px tall', (_name, text, selector) => {
    const body = rule(text, selector);
    expect(body, selector).not.toBeNull();
    expect(px(body!, 'min-height')).toBeGreaterThanOrEqual(44);
  });
});

test('toggle buttons are at least 44px wide (their halves touch, so no invisible padding sideways)', () => {
  const body = rule(css('home/home.css'), '.seg button');
  expect(body).not.toBeNull();
  expect(px(body!, 'min-width')).toBeGreaterThanOrEqual(44);
});

describe('page titles', () => {
  test('the header is three columns, so the title sits in the true centre', () => {
    const body = rule(css('bills/bills.css'), '.new-bill-bar');
    expect(body).toMatch(/display:\s*grid/);
    expect(body).toMatch(/grid-template-columns:\s*1fr auto 1fr/);
  });
});
