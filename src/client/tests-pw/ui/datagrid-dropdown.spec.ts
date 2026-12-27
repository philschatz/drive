import { test, expect } from '@playwright/test';
import ExcelJS from 'exceljs';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openApp, mdFieldTid, type App } from './support';

/**
 * Dropdowns and frozen panes, from an xlsx shaped like Google Sheets' export of
 * a budget: the Data sheet's header row is frozen, and its Category column is a
 * "Dropdown (from a range)" whose choices are a SORT(UNIQUE(…)) spill on another
 * sheet — a sheet the grid never loads, so only the HyperFormula worker can say
 * what the choices are.
 *
 * Jest covers the importer, the rule editor and the picker on their own; what
 * needs the browser is the grid itself (it cannot mount in jsdom) and the worker
 * reading choices off a computed range.
 */
test.describe.configure({ mode: 'serial' });

async function budgetXlsx(): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const data = wb.addWorksheet('Data', { views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }] });
  data.getCell('A1').value = 'Item';
  data.getCell('B1').value = 'Category';
  data.getCell('C1').value = 'Paid by'; // no dropdown: one is made in the app
  const items = [['Bread', 'Food'], ['Flat', 'Rent'], ['Apples', 'Food'], ['Train', 'Travel']];
  items.forEach(([item, cat], i) => {
    data.getCell(`A${i + 2}`).value = item;
    data.getCell(`B${i + 2}`).value = cat;
  });
  // Enough rows to scroll past the frozen header.
  for (let r = 6; r <= 80; r++) data.getCell(`A${r}`).value = `row ${r}`;
  const dropdown = { type: 'list' as const, allowBlank: true, showErrorMessage: true, formulae: ['Lists!$A$2:$A$10'] };
  for (let r = 2; r <= 30; r++) data.getCell(`B${r}`).dataValidation = dropdown;

  const lists = wb.addWorksheet('Lists');
  lists.getCell('A1').value = 'Categories';
  // As Google writes it: the master cell holds the formula, the spill cells a
  // cached error the importer must leave out.
  lists.getCell('A2').value = {
    formula: 'SORT(UNIQUE(Data!B2:B5))', result: 'Food', shareType: 'array', ref: 'A2:A4',
  } as any;
  lists.getCell('A3').value = { error: '#NAME?' } as any;
  lists.getCell('A4').value = { error: '#NAME?' } as any;

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drive-dropdown-')), 'budget.xlsx');
  fs.writeFileSync(file, Buffer.from(await wb.xlsx.writeBuffer()));
  return file;
}

test.describe('DataGrid dropdowns', () => {
  let app: App;

  test.beforeAll(async ({ browser }) => {
    app = await openApp(browser, 'datagrid-dropdown');
    const file = await budgetXlsx();
    await app.page.getByRole('button', { name: 'New document' }).click();
    const chooser = app.page.waitForEvent('filechooser');
    await app.page.getByTestId('create-doc-sheet').locator('md-list-item', { hasText: 'Import .xlsx' }).click();
    await (await chooser).setFiles(file);
    await expect(app.page).toHaveURL(/#\/d\//, { timeout: 60_000 });
    await expect(app.page.locator('.datagrid-table')).toBeVisible({ timeout: 30_000 });
  });

  test.afterAll(async () => {
    app.assertNoFatalErrors();
    await app.close();
  });

  const cell = (c: number, r: number) => app.page.locator(`td.datagrid-cell[data-cell-col="${c}"][data-cell-row="${r}"]`);
  const editor = () => app.page.locator('.bottom-editor-cm .cm-content');
  const picker = () => app.page.getByTestId('choice-picker');
  const choices = () => picker().getByTestId('choice');
  // A row's own text: md-list-item's text also carries its shadow DOM and icons.
  const choiceNames = () => picker().locator('[data-testid="choice"] > [slot="headline"]');

  test('the frozen header row stays put while the sheet scrolls', async () => {
    await expect(cell(0, 0)).toHaveText('Item', { timeout: 15_000 });
    expect(await cell(0, 0).evaluate(el => getComputedStyle(el).position)).toBe('sticky');
    // Measured against the scroll container: scrolling down also hides the app
    // bar, which moves the whole grid up the page.
    const container = app.page.locator('.datagrid-container');
    const offset = async () => (await cell(0, 0).boundingBox())!.y - (await container.boundingBox())!.y;
    const before = await offset();
    await container.evaluate(el => { el.scrollTop = 600; });
    expect(await container.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    // Sticky positioning may land half a pixel off.
    await expect.poll(async () => Math.abs((await offset()) - before)).toBeLessThan(1);
    await container.evaluate(el => { el.scrollTop = 0; });
  });

  test('a dropdown cell lists its computed choices, and picking one writes it', async () => {
    await expect(cell(1, 1).locator('.datagrid-dropdown-hint')).toBeVisible();
    await cell(1, 1).click();
    await cell(1, 1).getByTestId('dropdown-chevron').click();
    await expect(picker()).toBeVisible();
    // Read by the worker off the SORT(UNIQUE()) spill on the other sheet.
    await expect(choiceNames()).toHaveText(['Food', 'Rent', 'Travel'], { timeout: 15_000 });
    await choices().filter({ hasText: 'Travel' }).click();
    await expect(cell(1, 1)).toHaveText('Travel');
    await expect(picker()).toBeHidden();
  });

  test('typing a value that is not a choice is refused, and the edit stays open', async () => {
    await cell(1, 2).click();
    await editor().click();
    await editor().press('ControlOrMeta+a');
    await editor().pressSequentially('Pizza', { delay: 10 });
    await editor().press('Enter');
    // Exact: the toast also announces itself to screen readers as "Notification …".
    await expect(app.page.getByText(`"Pizza" isn't one of this cell's choices`, { exact: true })).toBeVisible();
    await expect(cell(1, 2)).toHaveClass(/editing/);
    await editor().press('Escape');
    await expect(cell(1, 2)).toHaveText('Rent');
  });

  test('a typed choice in another spelling is written in the list\'s', async () => {
    await cell(1, 2).click();
    await editor().click();
    await editor().press('ControlOrMeta+a');
    await editor().pressSequentially('food', { delay: 10 });
    await editor().press('Enter');
    await expect(cell(1, 2)).toHaveText('Food');
  });

  test('Alt+Down opens the choices of the selected cell', async () => {
    await cell(1, 3).click();
    await app.page.keyboard.press('Alt+ArrowDown');
    await expect(picker()).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(picker()).toBeHidden();
  });

  test('a value that got in without being typed is marked, not refused', async () => {
    // A formula is never refused (nor is a paste or a peer's edit).
    await cell(1, 6).click();
    await editor().click();
    await editor().pressSequentially('="Pizza"', { delay: 10 });
    await editor().press('Enter');
    await expect(cell(1, 6)).toHaveText('Pizza');
    await expect(cell(1, 6)).toHaveAttribute('data-off-choice', '');
    await expect(cell(1, 6).locator('.datagrid-off-choice')).toBeVisible();
  });

  test('a dropdown made in the app, from the cell menu', async () => {
    await cell(2, 1).click({ button: 'right' });
    await app.page.getByRole('menuitem', { name: /Dropdown…/ }).click();
    const source = mdFieldTid(app.page, 'dv-source');
    await expect(source).toBeVisible();
    await source.fill('Lists!A2:A4');
    await app.page.getByTestId('dv-source-save').click();
    await app.page.keyboard.press('Escape');
    await expect(app.page.getByTestId('dv-editor')).toBeHidden();

    await cell(2, 1).click();
    await cell(2, 1).getByTestId('dropdown-chevron').click();
    // The choices follow the data: an earlier test turned the one Rent into Food.
    await expect(choiceNames()).toHaveText(['Food', 'Travel'], { timeout: 15_000 });
    await choices().filter({ hasText: 'Travel' }).click();
    await expect(cell(2, 1)).toHaveText('Travel');
  });
});
