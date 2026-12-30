import { useEffect, useRef } from 'preact/hooks';

export interface SheetTabInfo {
  id: string;
  name: string;
  hidden?: boolean;
}

/**
 * Overview-mode bottom bar managing spreadsheets: a hamburger opening the
 * all-sheets list, the sheets' tabs, and an add-sheet button. Tabs that do not
 * fit scroll sideways between the two buttons, which stay on screen.
 * The active tab has the bar's own background and a dropdown arrow that opens
 * the sheet-options sheet (rename / hide / move / freeze).
 */
export function SheetTabsBar({
  sheets,
  currentSheetId,
  readOnly,
  onSelect,
  onAdd,
  onOpenList,
  onOpenOptions,
  diffSheets,
}: {
  sheets: SheetTabInfo[];
  currentSheetId: string;
  /** Read-only grid: switching sheets stays, all mutations go. */
  readOnly?: boolean;
  onSelect: (id: string) => void;
  onAdd: () => void;
  /** Open the all-sheets list (bottom sheet). */
  onOpenList: () => void;
  /** Open the options sheet for the active sheet. */
  onOpenOptions: (id: string) => void;
  /** History mode: per sheet id, what the version on screen did to it. */
  diffSheets?: Map<string, 'added' | 'removed' | 'changed'> | null;
}) {
  const visibleSheets = sheets.filter(s => !s.hidden);

  // The active tab may be out of view: picked from the list, or just added.
  const activeTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [currentSheetId, visibleSheets.length]);

  return (
    <div className="sheet-tabs-bar" data-testid="sheet-tabs-bar">
      <button
        className="inline-flex items-center justify-center h-10 w-10 rounded-full state-layer shrink-0"
        aria-label="All sheets"
        title="All sheets"
        onClick={onOpenList}
      >
        <span className="material-symbols-outlined" style={{ fontSize: 22 }}>menu</span>
      </button>
      <div className="sheet-tabs-scroll">
        {visibleSheets.map(sheet => {
          const isActive = sheet.id === currentSheetId;
          return (
            <button
              key={sheet.id}
              ref={isActive ? activeTabRef : undefined}
              aria-current={isActive ? 'true' : undefined}
              data-sheet-tab={sheet.id}
              data-mark={diffSheets?.get(sheet.id)}
              className="sheet-tab md-label-large state-layer"
              onClick={() => (isActive ? !readOnly && onOpenOptions(sheet.id) : onSelect(sheet.id))}
            >
              {sheet.name}
              {isActive && !readOnly && (
                <span className="material-symbols-outlined" style={{ fontSize: 20, marginRight: -6 }}>arrow_drop_down</span>
              )}
            </button>
          );
        })}
      </div>
      {!readOnly && (
        <button
          className="inline-flex items-center justify-center h-10 w-10 rounded-full state-layer shrink-0"
          aria-label="Add sheet"
          title="Add sheet"
          onClick={onAdd}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 22 }}>add</span>
        </button>
      )}
    </div>
  );
}
