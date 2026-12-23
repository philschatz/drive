/**
 * Files dragged onto the window, while the calling component is mounted.
 *
 * Listens on `window` rather than an element, so a drop anywhere on the page
 * is taken, margins included: a file dropped where nothing claims it would
 * make the browser navigate away to show it. Only drags that carry files
 * count, so text or a link dragged in from another page is left alone.
 *
 * Returns whether files are being dragged over the window, for an overlay.
 * `onDrop` gets the drop's DataTransfer during the event — read it there and
 * then (see `filesFromDrop`), since the browser empties it afterwards.
 */
import { useEffect, useRef, useState } from 'preact/hooks';

const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

export function useFileDrop(onDrop: (dt: DataTransfer) => void): boolean {
  const [dragging, setDragging] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    // dragenter/dragleave fire for every element the pointer crosses, so count
    // them: the drag has left the window when they balance out.
    let depth = 0;
    const enter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault(); // what makes this a drop target at all
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const leave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      if (e.dataTransfer) onDropRef.current(e.dataTransfer);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);

  return dragging;
}
