/**
 * DataValidationEditor: a dropdown's cells and source, one change per Save.
 *
 * The harness keeps the document in component state and applies each change
 * the way the worker does — rebuilt from the function's source text — so a
 * change that leans on a closure or an import fails here, not only in the app.
 * md-* elements are unregistered under jsdom: rows are addressed by testid and
 * MdTextField is a plain <input>.
 */
import { render, screen, fireEvent } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import * as workerApi from '../../worker-api';
import { DataValidationEditor } from './DataValidationEditor';
import type { CellRange } from './data-validation';

jest.mock('../../worker-api');
const mock = workerApi as any;

const DOC = 'doc-dv-editor';
const dataLines = { rowIds: ['r1', 'r2', 'r3', 'r4', 'r5'], colIds: ['c1', 'c2', 'c3'] };
const listLines = { rowIds: ['l1', 'l2', 'l3', 'l4'], colIds: ['k1', 'k2'] };
const names: Record<string, string> = { s1: 'Data', s2: 'My Lists' };
const lines = (id: string) => (id === 's1' ? dataLines : id === 's2' ? listLines : undefined);
const sheetIdLookup = (name: string) => Object.keys(names).find(id => names[id].toLowerCase() === name.toLowerCase());

const C2_C4: CellRange = { rangeRowStart: 'r2', rangeRowEnd: 'r4', rangeColStart: 'c3', rangeColEnd: 'c3' };
const SOURCE = { sheetId: 's2', rangeRowStart: 'l2', rangeRowEnd: 'l4', rangeColStart: 'k1', rangeColEnd: 'k1' };

function setup({ rules = {}, ruleId = 'dv1', newRanges = null, canEdit = true }: {
  rules?: Record<string, any>;
  ruleId?: string;
  newRanges?: Record<string, CellRange> | null;
  canEdit?: boolean;
} = {}) {
  const changes: string[] = [];
  let current: any;
  const onClose = jest.fn();
  function Harness() {
    const [doc, setDoc] = useState<any>({ sheets: { s1: { dataValidations: rules }, s2: {} } });
    current = doc;
    const mutate = (fn: (d: any, ...args: any[]) => void, args: unknown[]) => {
      changes.push(fn.name);
      const next = JSON.parse(JSON.stringify(doc));
      (new Function('return ' + fn.toString())())(next, ...args);
      setDoc(next);
    };
    return (
      <DataValidationEditor
        open
        docId={DOC}
        sheetId="s1"
        ruleId={ruleId}
        rule={doc.sheets.s1.dataValidations?.[ruleId]}
        newRanges={newRanges}
        sortedRowIds={dataLines.rowIds}
        sortedColIds={dataLines.colIds}
        sheetName={id => names[id]}
        sheetIdLookup={sheetIdLookup}
        sheetLines={lines}
        canEdit={canEdit}
        mutate={mutate}
        onClose={onClose}
      />
    );
  }
  render(<Harness />);
  return { changes, onClose, doc: () => current };
}

const input = (id: string) => screen.getByTestId(id) as HTMLInputElement;
const type = (id: string, value: string) => fireEvent.input(input(id), { target: { value } });

describe('DataValidationEditor', () => {
  beforeEach(() => mock.__reset());

  it('creates a new dropdown over the selection with one change, from its "Choices from" pane', () => {
    const { changes, doc, onClose } = setup({ newRanges: { x: C2_C4 } });
    // Opens straight on the source field.
    expect(input('dv-source').value).toBe('');
    type('dv-source', "'My Lists'!A2:A4");
    fireEvent.click(screen.getByTestId('dv-source-save'));
    expect(changes).toEqual(['createDropdownChange']);
    expect(doc().sheets.s1.dataValidations.dv1).toEqual({ index: 0, ranges: { x: C2_C4 }, source: SOURCE });
    expect(onClose).not.toHaveBeenCalled();
    // Back on the list, describing the rule.
    expect(screen.getByTestId('dv-ranges-row').textContent).toContain('C2:C4');
    expect(screen.getByTestId('dv-source-row').textContent).toContain("'My Lists'!A2:A4");
  });

  it('cancelling a new dropdown closes it without a change', () => {
    const { changes, onClose } = setup({ newRanges: { x: C2_C4 } });
    type('dv-source', 'Data!A1:A3');
    fireEvent.click(screen.getByTestId('dv-source-cancel'));
    expect(changes).toEqual([]);
    expect(onClose).toHaveBeenCalled();
  });

  it('will not save a source that is not a range on an existing sheet', () => {
    const { changes } = setup({ newRanges: { x: C2_C4 } });
    const save = () => screen.getByTestId('dv-source-save') as HTMLButtonElement;
    for (const bad of ['Nowhere!A1:A3', 'My Lists!A1:A99', 'not a range', '']) {
      type('dv-source', bad);
      expect(save().disabled).toBe(true);
    }
    // No sheet name: this sheet.
    type('dv-source', 'A1:A5');
    expect(save().disabled).toBe(false);
    expect(changes).toEqual([]);
  });

  it('changes the cells with one change, and refuses ranges off the sheet', () => {
    const { changes, doc } = setup({ rules: { dv1: { index: 0, ranges: { x: C2_C4 }, source: SOURCE } } });
    fireEvent.click(screen.getByTestId('dv-ranges-row'));
    expect(input('dv-ranges').value).toBe('C2:C4');
    type('dv-ranges', 'A1:A9');
    expect((screen.getByTestId('dv-ranges-save') as HTMLButtonElement).disabled).toBe(true);
    type('dv-ranges', 'B1:B2, C5');
    fireEvent.click(screen.getByTestId('dv-ranges-save'));
    expect(changes).toEqual(['setDropdownFieldChange']);
    expect(Object.values(doc().sheets.s1.dataValidations.dv1.ranges)).toEqual([
      { rangeRowStart: 'r1', rangeRowEnd: 'r2', rangeColStart: 'c2', rangeColEnd: 'c2' },
      { rangeRowStart: 'r5', rangeRowEnd: 'r5', rangeColStart: 'c3', rangeColEnd: 'c3' },
    ]);
  });

  it('changes the source with one change', () => {
    const { changes, doc } = setup({ rules: { dv1: { index: 0, ranges: { x: C2_C4 }, source: SOURCE } } });
    fireEvent.click(screen.getByTestId('dv-source-row'));
    expect(input('dv-source').value).toBe("'My Lists'!A2:A4");
    type('dv-source', "'my lists'!B1:B4");
    fireEvent.click(screen.getByTestId('dv-source-save'));
    expect(changes).toEqual(['setDropdownFieldChange']);
    expect(doc().sheets.s1.dataValidations.dv1.source)
      .toEqual({ sheetId: 's2', rangeRowStart: 'l1', rangeRowEnd: 'l4', rangeColStart: 'k2', rangeColEnd: 'k2' });
  });

  it('deletes with one change and closes', () => {
    const { changes, doc, onClose } = setup({ rules: { dv1: { index: 0, ranges: { x: C2_C4 }, source: SOURCE } } });
    fireEvent.click(screen.getByTestId('dv-delete'));
    expect(changes).toEqual(['deleteDropdownChange']);
    expect(doc().sheets.s1.dataValidations).toBeUndefined();
    expect(onClose).toHaveBeenCalled();
  });

  it('read-only: shows the rule, opens no pane, offers no delete', () => {
    setup({ rules: { dv1: { index: 0, ranges: { x: C2_C4 }, source: SOURCE } }, canEdit: false });
    fireEvent.click(screen.getByTestId('dv-source-row'));
    expect(screen.queryByTestId('dv-source-save')).toBeNull();
    expect(screen.queryByTestId('dv-delete')).toBeNull();
  });
});
