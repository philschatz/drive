/**
 * Shown while files are dragged over a page that takes them. It takes no
 * pointer events: the window listeners in useFileDrop do the work.
 */
export function DropOverlay({ title, detail }: { title: string; detail?: string }) {
  return (
    <div
      data-testid="drop-overlay"
      className="fixed inset-0 z-50 pointer-events-none bg-background/80 backdrop-blur-sm p-4"
    >
      <div className="h-full w-full rounded-3xl border-2 border-dashed border-primary flex flex-col items-center justify-center gap-2 text-center px-6">
        <span className="material-symbols-outlined text-primary" style={{ fontSize: 48 }}>upload_file</span>
        <p className="md-title-medium">{title}</p>
        {detail && <p className="md-body-medium text-muted-foreground">{detail}</p>}
      </div>
    </div>
  );
}
