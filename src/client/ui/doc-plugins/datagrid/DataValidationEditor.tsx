import { MdTextField } from '@/components/ui/md-text-field';
import { PropertySheet, SheetActions, SheetActionItem } from '../../common/PropertySheet';
import type { PropertyDef } from '../../common/PropertySheet';
import { FieldEditor } from '../../common/FieldEditor';
import type { DataValidationRule } from '../../../../shared/schemas/datagrid';
import {
  parseA1Ranges, formatA1Ranges, parseSourceRef, formatSourceRef,
  createDropdownChange, setDropdownFieldChange, deleteDropdownChange,
  type CellRange, type SheetIdLookup, type SheetLinesLookup,
} from './data-validation';

/** Ids are minted on Save; validating only needs to know the text parses. */
const noId = () => '_';

export interface DataValidationEditorProps {
  open: boolean;
  docId: string | undefined;
  sheetId: string;
  ruleId: string;
  /** The stored rule; undefined while a new one has not been created yet. */
  rule: DataValidationRule | undefined;
  /** For a new rule: the cells it will apply to (the selection). */
  newRanges: Record<string, CellRange> | null;
  sortedRowIds: string[];
  sortedColIds: string[];
  sheetName: (sheetId: string) => string | undefined;
  sheetIdLookup: SheetIdLookup;
  sheetLines: SheetLinesLookup;
  canEdit: boolean;
  mutate: (fn: (d: any, ...args: any[]) => void, args: unknown[]) => void;
  onClose: () => void;
}

/**
 * One dropdown: the cells it applies to, and the range its choices come from.
 * Each is a single-field transactional pane (one Save, one change). A new rule
 * opens straight on "Choices from", whose Save creates it over the selection —
 * so making a dropdown is one change, and Cancel there leaves nothing behind.
 */
export function DataValidationEditor({
  open, docId, sheetId, ruleId, rule, newRanges,
  sortedRowIds, sortedColIds, sheetName, sheetIdLookup, sheetLines,
  canEdit, mutate, onClose,
}: DataValidationEditorProps) {
  const isNew = !rule;
  const ranges = rule?.ranges ?? newRanges ?? {};
  const rangesText = formatA1Ranges(ranges, sortedRowIds, sortedColIds);
  const sourceText = rule ? formatSourceRef(rule.source, sheetName, sheetLines) : '';

  const parseRanges = (text: string, mint?: () => string) =>
    parseA1Ranges(text, sortedRowIds, sortedColIds, mint);
  const parseSource = (text: string) => parseSourceRef(text, sheetId, sheetIdLookup, sheetLines);

  const properties: PropertyDef[] = [
    {
      id: 'dv-ranges',
      prop: 'ranges',
      label: 'Applies to',
      icon: 'select_all',
      summary: () => rangesText,
      transactional: true,
      render: canEdit && !isNew ? ({ back }) => (
        <FieldEditor
          data-testid="dv-ranges"
          value={rangesText}
          validate={v => parseRanges(v, noId) !== null}
          onCancel={back}
          onSave={v => {
            const next = parseRanges(v);
            if (next) mutate(setDropdownFieldChange, [sheetId, ruleId, 'ranges', next]);
            back();
          }}
        >
          {({ value, onInput, save }) => (
            <MdTextField
              label="Cells"
              data-testid="dv-ranges"
              value={value}
              supportingText="On this sheet, e.g. C3:C100 or C3:C100, E3:E100"
              onInput={onInput}
              onEnter={save}
            />
          )}
        </FieldEditor>
      ) : undefined,
    },
    {
      id: 'dv-source',
      prop: 'source',
      label: 'Choices from',
      icon: 'list',
      summary: () => sourceText,
      transactional: true,
      render: canEdit ? ({ back }) => (
        <FieldEditor
          data-testid="dv-source"
          value={sourceText}
          validate={v => parseSource(v) !== null}
          // Nothing exists yet for a new rule, so backing out closes it.
          onCancel={isNew ? onClose : back}
          onSave={v => {
            const source = parseSource(v);
            if (!source) return;
            if (isNew) {
              if (!newRanges) return;
              mutate(createDropdownChange, [sheetId, ruleId, newRanges, source]);
            } else {
              mutate(setDropdownFieldChange, [sheetId, ruleId, 'source', source]);
            }
            back();
          }}
        >
          {({ value, onInput, save }) => (
            <MdTextField
              label="Range"
              data-testid="dv-source"
              value={value}
              supportingText="The cells whose values are the choices, e.g. Lists!A2:A50"
              onInput={onInput}
              onEnter={save}
            />
          )}
        </FieldEditor>
      ) : undefined,
    },
  ];

  return (
    <PropertySheet
      open={open}
      title={isNew ? 'New dropdown' : 'Dropdown'}
      data-testid="dv-editor"
      // A rule not created yet is at no path in the document.
      presence={isNew ? null : { docId, path: ['sheets', sheetId, 'dataValidations', ruleId] }}
      properties={properties}
      initialDetailId={isNew ? 'dv-source' : null}
      onClose={onClose}
      footer={canEdit && !isNew ? (
        <SheetActions>
          <SheetActionItem
            icon="delete"
            label="Delete dropdown"
            destructive
            data-testid="dv-delete"
            onClick={() => { mutate(deleteDropdownChange, [sheetId, ruleId]); onClose(); }}
          />
        </SheetActions>
      ) : undefined}
    />
  );
}
