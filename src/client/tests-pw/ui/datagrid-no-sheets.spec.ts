import { test, expect } from '@playwright/test';
import { openApp } from './support';

/**
 * An import creates its document first and adds the sheets in later changes, so
 * its version 1 has none. Restoring that used to leave a page with nothing under
 * the title bar, which stayed blank even while previewing, or after restoring, a
 * version that has sheets. Here because the grid cannot mount in jsdom; which
 * sheet gets picked is covered by useDataGridDoc.test.tsx.
 */
test('a spreadsheet restored to version 1 says it has no sheets, and comes back from there', async ({ browser }) => {
  const app = await openApp(browser, 'datagrid-no-sheets');
  const { page } = app;
  const cell = (c: number, r: number) => page.locator(`td.datagrid-cell[data-cell-col="${c}"][data-cell-row="${r}"]`);
  const rows = page.getByTestId('history-row');
  const placeholder = page.getByTestId('grid-placeholder');

  await page.getByRole('button', { name: 'New document' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('create-doc-sheet').locator('md-list-item', { hasText: 'Import .xlsx' }).click();
  await (await chooser).setFiles({ name: 'budget.csv', mimeType: 'text/csv', buffer: Buffer.from('Item,Cost\nBread,=1+2\n') });
  await expect(cell(1, 1)).toHaveText('3', { timeout: 60_000 });

  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByTitle('History', { exact: true }).click();
  await rows.last().getByRole('button', { name: 'Restore' }).click(); // openApp accepts the confirm()
  await expect(placeholder).toContainText('no sheets');

  await page.reload();
  await expect(placeholder).toContainText('no sheets', { timeout: 60_000 });

  // Newest first: the row below the newest is the document before that restore.
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByTitle('History', { exact: true }).click();
  await rows.nth(1).getByTitle('Preview this version').click();
  await expect(cell(0, 1)).toHaveText('Bread');
  await rows.nth(1).getByRole('button', { name: 'Restore' }).click();
  await expect(rows).toHaveCount(0);
  await expect(cell(0, 1)).toHaveText('Bread');
  await expect(cell(1, 1)).toHaveText('3'); // the formula worker followed too

  app.assertNoFatalErrors();
  await app.close();
});
