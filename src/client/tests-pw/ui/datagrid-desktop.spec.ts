import { test, expect } from '@playwright/test';
import { openApp, createDocViaUI, renameDocViaUI, type App } from './support';

/**
 * The DataGrid on a desktop viewport: the two things about it that only a real
 * browser has. CodeMirror is a contenteditable, so values go in with
 * pressSequentially rather than fill(); and clipboard work needs a native
 * ClipboardEvent and the async Clipboard API, which exist nowhere else.
 *
 * The context is opened with the clipboard permissions granted. CI runs
 * Playwright's bundled Chrome Headless Shell, whose permission manager answers
 * "ask" to everything not granted over CDP — so without the grant the copy's
 * `navigator.clipboard.write` is refused (silently: the app swallows it), the OS
 * clipboard never gets the value, and the second paste below finds nothing to
 * read. Real Chrome auto-grants sanitized clipboard writes under a user gesture,
 * which is why that failure never reproduced against the system Chromium.
 *
 * The formula semantics behind all of it are covered exhaustively in Jest
 * (datagrid.test.ts, formula-parser.test.ts, commands.test.ts) — including the
 * parse and dispatch halves of paste. The asymmetry the clipboard cases guard is
 * the wiring: Ctrl+C is handled entirely in the grid's keydown handler, while
 * Ctrl+V used to depend *solely* on a native `paste` event reaching one
 * conditionally-rendered container. Whenever that event didn't arrive, copy kept
 * working and paste silently did nothing.
 *
 * One app boot for both concerns; the grid CRUD runs first so the clipboard cases
 * inherit a populated sheet.
 */
test.describe.configure({ mode: 'serial' });

test.describe('DataGrid (desktop)', () => {
  let app: App;

  test.beforeAll(async ({ browser }) => {
    app = await openApp(browser, 'datagrid', {
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    await createDocViaUI(app, 'Spreadsheet', 'Test Spreadsheet');
    await expect(app.page.locator('.datagrid-table')).toBeVisible({ timeout: 10_000 });
  });

  test.afterAll(async () => {
    app.assertNoFatalErrors();
    await app.close();
  });

  const cell = (c: number, r: number) =>
    app.page.locator(`[data-cell-col="${c}"][data-cell-row="${r}"]`);

  /** Select a cell and type a value through the bottom editor bar. */
  const setCell = async (c: number, r: number, text: string) => {
    const editor = app.page.locator('.bottom-editor-cm .cm-content');
    await cell(c, r).click();
    await editor.click();
    await editor.pressSequentially(text, { delay: 20 });
    await editor.press('Enter');
    await expect(cell(c, r)).toContainText(text);
  };

  test('spreadsheet CRUD', async () => {
    const page = app.page;
    const editor = page.locator('.bottom-editor-cm .cm-content');

    // Selecting a cell enters focus mode and shows the bottom editor bar
    await cell(0, 0).click();
    await expect(page.getByTestId('focus-top-bar')).toBeVisible();
    await expect(page.getByTestId('bottom-editor-bar')).toBeVisible();
    await expect(page.getByTestId('quick-actions-row')).toBeVisible();

    // A1 = Hello, B1 = 42, B2 = 8 (setCell asserts each landed)
    await setCell(0, 0, 'Hello');
    await setCell(1, 0, '42');
    await setCell(1, 1, '8');

    // Let the HF worker process the cell values via automerge sync
    await page.waitForTimeout(500);

    // B3 = =B1+B2 -> 50, using the char strip's "=" key (which replaces the
    // quick actions while the editor is focused)
    await cell(1, 2).click();
    await editor.click();
    await expect(page.getByTestId('formula-char-strip')).toBeVisible();
    await expect(page.getByTestId('quick-actions-row')).toHaveCount(0);
    await page.getByRole('button', { name: 'Insert =' }).click();
    await editor.pressSequentially('B1+B2', { delay: 30 });
    await editor.press('Enter');
    await expect(cell(1, 2)).toContainText('50', { timeout: 10_000 });

    // Edit A1 in place: selecting it shows its value in the bottom editor
    await cell(0, 0).click();
    await editor.click();
    await editor.press('ControlOrMeta+a');
    await editor.pressSequentially('Updated', { delay: 30 });
    await editor.press('Enter');
    await expect(cell(0, 0)).toContainText('Updated');

    // Done exits focus mode; rename the spreadsheet from the overview bar's
    // kebab (the title is plain text now — renaming is deliberate).
    await page.getByRole('button', { name: 'Done' }).click();
    await renameDocViaUI(app, 'Renamed Sheet');
  });

  test('copy a cell, then paste it more than once', async () => {
    const page = app.page;
    await setCell(0, 0, 'Src');

    // Re-select the source: committing with Enter advances the selection.
    await cell(0, 0).click();
    await page.keyboard.press('ControlOrMeta+c');

    await cell(1, 1).click();
    await page.keyboard.press('ControlOrMeta+v');
    await expect(cell(1, 1)).toContainText('Src');

    // Copy once, paste many — the internal clipboard is consumed by the first
    // paste, so this second one proves the OS-clipboard path works too.
    await cell(2, 2).click();
    await page.keyboard.press('ControlOrMeta+v');
    await expect(cell(2, 2)).toContainText('Src');
  });

  test('paste TSV from another app', async () => {
    const page = app.page;
    // Put tab/newline-separated text on the clipboard the way a spreadsheet or
    // text editor would, with nothing copied in-app.
    await page.evaluate(() => navigator.clipboard.writeText('ext1\text2\next3\text4'));
    await page.reload();
    await expect(page.locator('.datagrid-table')).toBeVisible({ timeout: 20_000 });

    await cell(0, 4).click();
    await page.keyboard.press('ControlOrMeta+v');
    await expect(cell(0, 4)).toContainText('ext1');
    await expect(cell(1, 4)).toContainText('ext2');
    await expect(cell(0, 5)).toContainText('ext3');
    await expect(cell(1, 5)).toContainText('ext4');
  });

  test('a paste into the formula editor is left alone', async () => {
    const page = app.page;
    // The grid's listener is on `document`, so it must ignore an event whose
    // target is outside the grid container — otherwise typing a formula and
    // pasting into it would splatter cells instead.
    const editor = page.locator('.bottom-editor-cm .cm-content');
    await cell(2, 6).click();
    await editor.click();
    await page.keyboard.press('ControlOrMeta+v');
    await page.waitForTimeout(300);
    // Whatever the editor did with it, the grid must not have written C7's
    // neighbours as if it were a grid-level paste.
    await expect(cell(0, 6)).toHaveText('');
  });

  test('a formula over two lines, whose result is bigger than the sheet', async () => {
    const page = app.page;
    const editor = page.locator('.bottom-editor-cm .cm-content');
    const done = page.getByTestId('focus-top-bar').getByRole('button', { name: 'Done' });
    if (await done.isVisible()) await done.click();
    await page.getByRole('button', { name: 'Add sheet' }).click();      // 10 rows, 3 columns
    await expect(page.locator('[data-cell-col="0"][data-cell-row="0"]')).toHaveText('');

    await cell(0, 0).click();
    await editor.click();
    await editor.pressSequentially('=LET(n, 12,', { delay: 20 });
    await editor.press('Alt+Enter');
    await editor.pressSequentially('SEQUENCE(n, 4))', { delay: 20 });
    await editor.press('Enter');
    await expect(cell(2, 9)).toHaveText('39');

    // The rest is cut off, which is said, and the lines are added when asked for.
    const toast = page.getByTestId('cut-off-toast');
    await expect(toast).toContainText('2 rows and 1 column');
    await toast.getByRole('button', { name: 'Add' }).click();
    await expect(cell(3, 11)).toHaveText('48');
    await expect(toast).toHaveCount(0);

    await cell(0, 0).click();
    await expect(editor.locator('.cm-line')).toHaveText(['=LET(n, 12,', 'SEQUENCE(n, 4))']);
  });

  test('Ctrl+click selects separate cells', async () => {
    const page = app.page;
    const done = page.getByTestId('focus-top-bar').getByRole('button', { name: 'Done' });
    if (await done.isVisible()) await done.click();
    await page.getByRole('button', { name: 'Add sheet' }).click();
    await expect(cell(0, 0)).toHaveText('');
    for (const [row, text] of ['10', '20', '30'].entries()) await setCell(0, row, text);

    const add = { modifiers: ['ControlOrMeta' as const] };
    const inRange = page.locator('.datagrid-cell.in-range');
    const sum = page.getByTestId('aggregates-strip');

    await cell(0, 0).click();
    await cell(0, 2).click(add);
    await expect(inRange).toHaveCount(2);
    await expect(sum).toContainText('40');
    await expect(page.locator('.autofill-handle')).toHaveCount(0);

    // A second Ctrl+click takes the cell out again, and is not a double-click.
    await cell(0, 2).click(add);
    await expect(inRange).toHaveCount(0);
    await expect(cell(0, 0)).toHaveClass(/ selected/);
    await cell(0, 2).click(add);
    await expect(sum).toContainText('40');

    await page.keyboard.press('Delete');
    await expect(cell(0, 0)).toHaveText('');
    await expect(cell(0, 2)).toHaveText('');
    await expect(cell(0, 1)).toHaveText('20');

    // Ctrl+drag adds a range; a plain click goes back to one cell.
    await cell(0, 0).click();
    await page.keyboard.down('ControlOrMeta');
    await cell(1, 3).hover();
    await page.mouse.down();
    await cell(2, 4).hover();
    await page.mouse.up();
    await page.keyboard.up('ControlOrMeta');
    await expect(inRange).toHaveCount(5);
    await cell(1, 1).click();
    await expect(inRange).toHaveCount(0);
  });

  test('a row header\'s menu inserts a row', async () => {
    const page = app.page;
    const header = page.locator('.datagrid-row-header');
    const rows = await header.count();
    await expect(cell(0, 1)).toHaveText('20');
    await header.nth(1).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Insert 1 row above' }).click();
    await expect(cell(0, 2)).toHaveText('20');
    await expect(cell(0, 1)).toHaveText('');
    await expect(header).toHaveCount(rows + 1);
  });

  test('selected rows and columns are inserted and deleted from the bottom bar', async () => {
    const page = app.page;
    const rowHeader = page.locator('.datagrid-row-header');
    const colHeader = page.locator('.datagrid-col-header');
    const [rows, cols] = [await rowHeader.count(), await colHeader.count()];
    const button = (name: string) => page.getByTestId('quick-actions-row').getByRole('button', { name, exact: true });
    await expect(cell(0, 2)).toHaveText('20');

    // As many as are selected.
    await rowHeader.nth(1).click();
    await rowHeader.nth(2).click({ modifiers: ['Shift'] });
    await button('Insert 2 rows above').click();
    await expect(cell(0, 4)).toHaveText('20');
    await expect(rowHeader).toHaveCount(rows + 2);
    await button('Delete 2 rows').click();
    await expect(cell(0, 2)).toHaveText('20');
    await expect(rowHeader).toHaveCount(rows);
    await expect(page.getByTestId('sheet-tabs-bar')).toBeVisible();

    // The selection follows a moved row, and formatting goes to all of its cells.
    await rowHeader.nth(3).click();      // the corner is the first of these
    await button('Move up').click();
    await expect(cell(0, 1)).toHaveText('20');
    await expect(rowHeader.nth(2)).toHaveClass(/ selected/);
    await button('Bold').click();
    for (const col of [0, cols - 1]) await expect(cell(col, 1)).toHaveCSS('font-weight', '700');
    await expect(cell(0, 2)).not.toHaveCSS('font-weight', '700');

    // The selection is drawn over the cells, so no format can hide it: a tint
    // on each, and a border round them all.
    const edges = (col: number) => cell(col, 1).locator('.selection-tint').evaluate(el => {
      const s = getComputedStyle(el);
      return [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].join(' ');
    });
    expect(await edges(0)).toBe('2px 0px 2px 2px');
    expect(await edges(cols - 1)).toBe('2px 2px 2px 0px');

    await button('Resize rows…').click();
    await expect(page.getByTestId('resize-sheet')).toContainText('Applies to 1 row.');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('resize-sheet')).not.toBeVisible();

    await colHeader.nth(0).click();
    await expect(button('Insert 1 row above')).toHaveCount(0);
    await button('Insert 1 column left').click();
    await expect(cell(1, 1)).toHaveText('20');
    await expect(colHeader).toHaveCount(cols + 1);

    // A cell takes the selection back.
    await cell(1, 1).click();
    await expect(page.locator('.datagrid-col-header.selected')).toHaveCount(0);
    await expect(button('Insert 1 column left')).toHaveCount(0);
  });
});
