import { test, expect } from '@playwright/test';
import { openApp } from './support';

/**
 * The formula worker says how far it is while it is still calculating. Here
 * because only a real worker is busy and posting at the same time; what the bar
 * says is covered by hf-progress.test.ts and CalcProgress.test.tsx.
 */
test('a long calculation shows its progress, and stops showing it when the values are final', async ({ browser }) => {
  const app = await openApp(browser, 'datagrid-progress');
  const { page } = app;
  const cell = (c: number, r: number) => page.locator(`td.datagrid-cell[data-cell-col="${c}"][data-cell-row="${r}"]`);

  // Every text the bar shows, however briefly.
  await page.evaluate(() => {
    const seen: string[] = (window as any).__progress = [];
    new MutationObserver(() => {
      const text = document.querySelector('.calc-progress-text')?.textContent;
      if (text && seen[seen.length - 1] !== text) seen.push(text);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });

  const rows = 1500;
  const csv = Array.from({ length: rows }, () => `1,"=SUMPRODUCT(A$1:A$${rows},A$1:A$${rows})"\n`).join('');
  await page.getByRole('button', { name: 'New document' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('create-doc-sheet').locator('md-list-item', { hasText: 'Import .xlsx' }).click();
  await (await chooser).setFiles({ name: 'slow.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });

  await expect(cell(1, 0)).toHaveText(String(rows), { timeout: 60_000 });
  await expect(page.getByTestId('calc-progress')).toHaveCount(0);

  const seen: string[] = await page.evaluate(() => (window as any).__progress);
  const counts = seen.flatMap((text) => {
    const m = /^Calculating ([\d,]+) of ([\d,]+) formulas$/.exec(text);
    return m ? [m.slice(1).map(n => Number(n.replace(/,/g, '')))] : [];
  });
  expect(counts.length, `the bar showed: ${seen.join(' | ')}`).toBeGreaterThan(0);
  for (const [done, total] of counts) {
    expect(total).toBe(rows);
    expect(done).toBeLessThanOrEqual(total);
  }

  app.assertNoFatalErrors();
  await app.close();
});
