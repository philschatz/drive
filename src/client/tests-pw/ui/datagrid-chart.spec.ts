import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openApp, mdFieldTid, type App } from './support';
import { chartWorkbook, CHART_TITLE } from '../../../../tests/support/chart-xlsx';

/**
 * Charts, from an xlsx shaped like Google Sheets' export of a budget: a stacked
 * bar anchored to a cell of the first sheet, drawing a hidden sheet whose every
 * cell is a formula over two others — a sheet the grid never loads, so only the
 * HyperFormula worker can say what the bars are.
 *
 * Jest covers the importer, the chart, the panel and the editor on their own;
 * what needs the browser is the grid itself (it cannot mount in jsdom), the
 * worker computing a chart's values, and what a tap does.
 */
test.describe.configure({ mode: 'serial' });

async function workbookFile(): Promise<string> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drive-chart-')), 'budget.xlsx');
  fs.writeFileSync(file, await chartWorkbook());
  return file;
}

async function importWorkbook(app: App): Promise<void> {
  const file = await workbookFile();
  await app.page.getByRole('button', { name: 'New document' }).click();
  const chooser = app.page.waitForEvent('filechooser');
  await app.page.getByTestId('create-doc-sheet').locator('md-list-item', { hasText: 'Import .xlsx' }).click();
  await (await chooser).setFiles(file);
  await expect(app.page).toHaveURL(/#\/d\//, { timeout: 60_000 });
  await expect(app.page.locator('.datagrid-table')).toBeVisible({ timeout: 30_000 });
}

// The chart is on K20 of the first sheet.
const CHART_CELL: [number, number] = [10, 19];

/**
 * The chart's cell just above the sheet tabs, where the taller bottom bar opens
 * over it as soon as it is pressed.
 */
async function chartCellAtTheBottom(app: App): Promise<{ x: number; y: number }> {
  const page = app.page;
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chart-panel')).toBeHidden();
  const done = page.getByTestId('focus-top-bar').getByRole('button', { name: 'Done' });
  if (await done.isVisible()) await done.click();
  const cell = page.locator(`td.datagrid-cell[data-cell-col="${CHART_CELL[0]}"][data-cell-row="${CHART_CELL[1]}"]`);
  await page.locator('.datagrid-container').evaluate(el => { el.scrollTop = 0; });
  const box = (await cell.boundingBox())!;
  const tabs = (await page.getByTestId('sheet-tabs-bar').boundingBox())!;
  await page.setViewportSize({ width: page.viewportSize()!.width, height: Math.ceil(box.y + box.height + tabs.height + 14) });
  const at = (await cell.boundingBox())!;
  return { x: at.x + at.width / 2, y: at.y + at.height / 2 };
}

/** The chart opened, and its cell is above the bar; back in the overview, the tabs are there. */
async function expectChartAndCellInView(app: App): Promise<void> {
  const page = app.page;
  await expect(page.getByTestId('chart-panel')).toBeVisible();
  await page.waitForTimeout(600);
  await expect(page.getByTestId('chart-panel')).toBeVisible();     // no late click closed it
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chart-panel')).toBeHidden();
  const cell = page.locator('td.datagrid-cell.selected');
  await expect(cell).toHaveAttribute('data-cell-row', String(CHART_CELL[1]));
  const box = (await cell.boundingBox())!;
  const bar = (await page.getByTestId('bottom-editor-bar').boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(bar.y + 3);     // give or take the lines between rows
  await page.getByTestId('focus-top-bar').getByRole('button', { name: 'Done' }).click();
  await expect(page.getByTestId('sheet-tabs-bar')).toBeInViewport({ ratio: 0.9 });
}

test.describe('DataGrid charts', () => {
  let app: App;

  test.beforeAll(async ({ browser }) => {
    app = await openApp(browser, 'datagrid-chart');
    await importWorkbook(app);
  });

  test.afterAll(async () => {
    app.assertNoFatalErrors();
    await app.close();
  });

  const cell = (c: number, r: number) => app.page.locator(`td.datagrid-cell[data-cell-col="${c}"][data-cell-row="${r}"]`);
  const editor = () => app.page.locator('.bottom-editor-cm .cm-content');
  const panel = () => app.page.getByTestId('chart-panel');
  const tab = (name: string) => app.page.locator('[data-sheet-tab]', { hasText: new RegExp(`^${name}`) }).first();
  /** To another sheet. The tabs are put away while a cell is selected: "Done" brings them back. */
  const openSheet = async (name: string) => {
    const done = app.page.getByTestId('focus-top-bar').getByRole('button', { name: 'Done' });
    if (await done.isVisible()) await done.click();
    await tab(name).click();
  };
  const legend = () => panel().getByTestId('chart-legend-item');
  const totals = () => panel().getByTestId('chart-total');
  const labels = () => panel().locator('.dg-chart-label');

  test('the chart\'s cell shows an icon, and clicking it shows the chart', async () => {
    const [c, r] = CHART_CELL;
    await expect(cell(c, r).getByTestId('chart-icon')).toBeVisible({ timeout: 15_000 });
    await expect(app.page.getByTestId('chart-icon')).toHaveCount(1);     // the doughnut left none
    await cell(c, r).click();
    await expect(panel()).toBeVisible();
    await expect(panel().getByTestId('chart-panel-title')).toHaveText(CHART_TITLE);
    await expect(cell(c, r)).toHaveClass(/selected/);
  });

  test('its bars are computed from a hidden sheet of formulas', async () => {
    // Names, labels and values all come through `Chart Data`, which is hidden
    // and holds nothing but formulas over `Month Data` and the scale on `Summary`.
    await expect(panel().getByTestId('chart')).toBeVisible({ timeout: 30_000 });
    await expect(legend()).toHaveText(['Food', 'Rent', 'Refunds', 'Travel']);   // the chart's own order
    await expect(labels()).toHaveText(['Jan', 'Feb', 'Mar']);
    await expect(totals()).toHaveText(['1,050', '1,270', '1,090']);
    // A segment per number that is not zero: Jan has no travel, Feb no refund.
    await expect(panel().getByTestId('chart-seg')).toHaveCount(10);
  });

  test('a refund stacks left of zero', async () => {
    const box = async (bar: number, series: number) =>
      (await panel().locator(`[data-testid="chart-seg"][data-bar="${bar}"][data-series="${series}"]`).boundingBox())!;
    const refund = await box(0, 2);
    const food = await box(0, 0);
    const rent = await box(0, 1);
    expect(refund.x + refund.width).toBeLessThanOrEqual(food.x + 1);
    expect(food.x + food.width).toBeLessThanOrEqual(rent.x + 3);      // a 2px gap between segments
    // Rent (800) is drawn 16 times as long as the refund (50), give or take the gaps.
    expect(rent.width / refund.width).toBeGreaterThan(12);
    expect(rent.width / refund.width).toBeLessThan(20);
  });

  test('pointing at a bar names the segment and its value', async () => {
    const rent = panel().locator('[data-testid="chart-seg"][data-bar="1"][data-series="1"]');
    const at = (await rent.boundingBox())!;
    await app.page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await expect(panel().getByTestId('chart-readout')).toContainText('800');
    await expect(panel().getByTestId('chart-readout')).toContainText('Rent · Feb');
    await expect(panel().getByTestId('chart-readout')).toContainText('63% of 1,270');
  });

  test('the values are also a table', async () => {
    await panel().getByText('Values as a table').click();
    const rows = panel().getByTestId('chart-table').locator('tbody tr');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(2)).toHaveText(/Refunds\s*-50\s*0\s*-20/);   // a zero is a value: no segment, but a cell
    await app.page.keyboard.press('Escape');
    await expect(panel()).toBeHidden();
  });

  test('changing a cell the chart depends on changes the chart', async () => {
    // Summary!B2 scales every value on the hidden sheet.
    await cell(1, 1).click();
    await editor().click();
    await editor().press('ControlOrMeta+a');
    await editor().pressSequentially('2', { delay: 10 });
    await editor().press('Enter');
    await expect(cell(1, 1)).toHaveText('2');
    const [c, r] = CHART_CELL;
    await cell(c, r).click();
    await expect(totals()).toHaveText(['2,100', '2,540', '2,180'], { timeout: 15_000 });
    await app.page.keyboard.press('Escape');
  });

  test('the cell menu shows the chart too', async () => {
    const [c, r] = CHART_CELL;
    await cell(c, r).click({ button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Show chart' }).click();
    await expect(panel().getByTestId('chart')).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(panel()).toBeHidden();
  });

  test('the chart\'s cell is still a cell: closing the chart leaves it selected, to type into', async () => {
    const [c, r] = CHART_CELL;
    await cell(c, r).click();
    await expect(panel()).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(panel()).toBeHidden();
    await expect(cell(c, r)).toHaveClass(/selected/);
    // The grid has the keyboard back: the first key starts an edit.
    await app.page.keyboard.press('n');
    await expect(cell(c, r)).toHaveClass(/editing/);
    await editor().pressSequentially('ote', { delay: 20 });
    await editor().press('Enter');
    await expect(cell(c, r)).toHaveText('note');
    await expect(cell(c, r).getByTestId('chart-icon')).toBeVisible();
    await expect(panel()).toBeHidden();
  });

  test('a chart made in the app, from the selected cells', async () => {
    await openSheet('Month Data');
    await expect(cell(0, 0)).toHaveText('Category', { timeout: 15_000 });
    // A1:C3 — the header row, and Rent and Food for two months.
    await cell(0, 0).click();
    await cell(2, 2).click({ modifiers: ['Shift'] });
    await cell(1, 1).click({ button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Chart…' }).click();
    const range = mdFieldTid(app.page, 'chart-range');
    await expect(range).toHaveValue("'Month Data'!A1:C3");
    await app.page.getByTestId('chart-range-save').click();

    // Straight to the new chart: one series per row, named by column A.
    await expect(panel().getByTestId('chart')).toBeVisible({ timeout: 15_000 });
    await expect(legend()).toHaveText(['Rent', 'Food']);
    await expect(labels()).toHaveText(['Jan', 'Feb']);
    await expect(totals()).toHaveText(['1,100', '1,150']);
    await app.page.keyboard.press('Escape');
    // Its icon is beside the selection, on D1, next to what that cell holds.
    await expect(cell(3, 0).getByTestId('chart-icon')).toBeVisible();
    await expect(cell(3, 0)).toHaveText('Mar');
  });

  test('editing it: a title, more cells, and the other way round', async () => {
    await cell(3, 0).click();
    await panel().getByTestId('chart-edit').click();
    await app.page.getByTestId('chart-title-row').click();
    await mdFieldTid(app.page, 'chart-title').fill('Rent and food');
    await app.page.getByTestId('chart-title-save').click();

    await app.page.getByTestId('chart-range-row').click();
    await mdFieldTid(app.page, 'chart-range').fill("'Month Data'!A1:D3");
    await app.page.getByTestId('chart-range-save').click();
    await expect(app.page.getByTestId('chart-range-row')).toContainText("'Month Data'!A1:D3");

    // Closing the editor goes back to the chart.
    await app.page.keyboard.press('Escape');
    await expect(panel().getByTestId('chart-panel-title')).toHaveText('Rent and food');
    await expect(labels()).toHaveText(['Jan', 'Feb', 'Mar'], { timeout: 15_000 });
    await expect(totals()).toHaveText(['1,100', '1,150', '1,050']);

    // Series in columns: the months become the series, the categories the bars.
    await panel().getByTestId('chart-edit').click();
    await app.page.getByTestId('chart-series-in-row').click();
    await app.page.getByTestId('chart-series-in').click();
    // The menu renders in the top layer, outside the select.
    const columns = app.page.locator('md-select-option', { hasText: 'Columns' }).first();
    await expect(columns).toBeVisible();
    await columns.click();
    await expect(app.page.getByTestId('chart-series-in-row')).toContainText('Columns');
    await app.page.keyboard.press('Escape');
    await expect(legend()).toHaveText(['Jan', 'Feb', 'Mar'], { timeout: 15_000 });
    await expect(labels()).toHaveText(['Rent', 'Food']);
    await expect(totals()).toHaveText(['2,400', '900']);
    await app.page.keyboard.press('Escape');
  });

  test('it is listed under Format → Charts, and deleting it takes its icon away', async () => {
    await cell(0, 4).click();
    await app.page.getByRole('button', { name: 'Text formatting' }).click();
    await app.page.getByTestId('charts-row').click();
    const list = app.page.getByTestId('chart-list');
    await expect(list.locator('md-list-item[data-testid^="chart-item-"]')).toHaveCount(1);
    await expect(list).toContainText('Rent and food');
    await expect(list).toContainText('On D1');
    await list.locator('md-list-item[data-testid^="chart-item-"]').click();
    await expect(panel().getByTestId('chart')).toBeVisible();

    await panel().getByTestId('chart-edit').click();
    await app.page.getByTestId('chart-delete').click();
    await expect(panel()).toBeHidden();
    await expect(app.page.getByTestId('chart-editor')).toBeHidden();
    await expect(app.page.getByTestId('chart-icon')).toHaveCount(0);
  });

  test('the imported chart is in the document: it is there after a reload', async () => {
    await openSheet('Summary');
    const [c, r] = CHART_CELL;
    await expect(cell(c, r).getByTestId('chart-icon')).toBeVisible({ timeout: 15_000 });
    await app.page.reload();
    await expect(cell(c, r).getByTestId('chart-icon')).toBeVisible({ timeout: 60_000 });
    await cell(c, r).click();
    await expect(legend()).toHaveText(['Food', 'Rent', 'Refunds', 'Travel'], { timeout: 30_000 });
    await app.page.keyboard.press('Escape');
  });

  test('a click on its cell at the bottom of the grid, which the bottom bar covers', async () => {
    const { x, y } = await chartCellAtTheBottom(app);
    await app.page.mouse.move(x, y);
    await app.page.mouse.down();
    await expect(app.page.getByTestId('bottom-editor-bar')).toBeVisible();
    await app.page.mouse.up();
    await expectChartAndCellInView(app);
  });
});

test.describe('DataGrid charts, by touch', () => {
  let app: App;

  test.beforeAll(async ({ browser }) => {
    app = await openApp(browser, 'datagrid-chart-touch', { viewport: { width: 390, height: 844 }, hasTouch: true });
    await importWorkbook(app);
  });

  test.afterAll(async () => {
    app.assertNoFatalErrors();
    await app.close();
  });

  const cell = (c: number, r: number) => app.page.locator(`td.datagrid-cell[data-cell-col="${c}"][data-cell-row="${r}"]`);
  const panel = () => app.page.getByTestId('chart-panel');
  const tapCell = async (c: number, r: number) => {
    const box = (await cell(c, r).boundingBox())!;
    await app.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  };

  test('a tap on the chart\'s cell shows the chart, which fits the phone', async () => {
    const [c, r] = CHART_CELL;
    await cell(c, r).scrollIntoViewIfNeeded();
    await expect(cell(c, r).getByTestId('chart-icon')).toBeVisible({ timeout: 15_000 });
    await tapCell(c, r);
    await expect(panel().getByTestId('chart')).toBeVisible({ timeout: 30_000 });
    // Nothing spills sideways: the bars are sized to the sheet, not scaled.
    const overflow = await panel().evaluate(el => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(panel().getByTestId('chart-total')).toHaveText(['1,050', '1,270', '1,090']);
  });

  test('tapping a bar names its segment', async () => {
    const track = panel().getByTestId('chart-track').nth(1);
    const box = (await track.boundingBox())!;
    await app.page.touchscreen.tap(box.x + box.width * 0.75, box.y + box.height / 2);
    await expect(panel().getByTestId('chart-readout')).toContainText('· Feb');
    // And a legend entry picks a series out.
    await panel().getByTestId('chart-legend-item').nth(1).tap();
    await expect(panel().getByTestId('chart-readout')).toContainText('Rent, all bars');
  });

  test('a second tap on the cell, now selected, shows it again and it stays', async () => {
    await app.page.getByRole('button', { name: 'Close' }).tap();
    await expect(panel()).toBeHidden();
    const [c, r] = CHART_CELL;
    await expect(cell(c, r)).toHaveClass(/selected/);
    // The selected cell captures its touches (to resize the selection), so
    // this tap takes another path than the first.
    await tapCell(c, r);
    await expect(panel()).toBeVisible();
    await app.page.waitForTimeout(600);
    await expect(panel()).toBeVisible();     // no late click closed it through the backdrop
  });

  test('a tap on its cell at the bottom of the grid, which the bottom bar covers', async () => {
    const { x, y } = await chartCellAtTheBottom(app);
    await app.page.touchscreen.tap(x, y);
    await expectChartAndCellInView(app);
  });
});
