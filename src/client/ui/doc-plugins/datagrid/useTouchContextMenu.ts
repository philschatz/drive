import { useEffect } from 'preact/hooks';
import type { RefObject } from 'preact';

const HOLD_MS = 550;
/** Movement (px) that makes a touch a drag: the same as for resizing the selection. */
const MOVE_PX = 8;

/**
 * A `contextmenu` event for a held touch, in every browser. iOS Safari sends
 * none, so there the grid's menus had nothing to open them. When the browser
 * sends its own first, as Chrome on Android does, this one is not sent; when it
 * comes second, it is dropped.
 *
 * Radix's trigger has a hold timer too, but it opens its menu without any event:
 * a cell or header is never told, and the menu comes up empty. The
 * `pointercancel` sent to the container stops that timer.
 */
export function useTouchContextMenu(containerRef: RefObject<HTMLElement>, enabled: boolean): void {
  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let start: { id: number; x: number; y: number; target: Element } | null = null;
    /** This touch has had its menu. */
    let opened = false;
    let sending = false;

    const stop = () => { clearTimeout(timer); start = null; };

    const open = () => {
      if (!start) return;
      const { x, y, target } = start;
      stop();
      opened = true;
      container.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch' }));
      sending = true;
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
      sending = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      stop();
      opened = false;
      if (e.pointerType === 'mouse' || !e.isPrimary) return;      // a second finger ends the hold
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, target: e.target as Element };
      timer = setTimeout(open, HOLD_MS);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (start && e.pointerId === start.id && Math.abs(e.clientX - start.x) + Math.abs(e.clientY - start.y) >= MOVE_PX) stop();
    };
    const onContextMenu = (e: Event) => {
      if (sending) return;
      if (opened) {
        e.preventDefault();
        e.stopImmediatePropagation();
      } else if (start) {
        stop();
        opened = true;
      }
    };
    // Letting go is not a tap: the mouse events after one would select the cell
    // alone, and the menu's Copy would copy that instead of the selection.
    const onTouchEnd = (e: TouchEvent) => {
      if (opened && e.cancelable) e.preventDefault();
    };

    const capture = { capture: true };
    container.addEventListener('pointerdown', onPointerDown, capture);
    container.addEventListener('pointermove', onPointerMove, capture);
    container.addEventListener('pointerup', stop, capture);
    container.addEventListener('pointercancel', stop, capture);
    container.addEventListener('contextmenu', onContextMenu, capture);
    container.addEventListener('touchend', onTouchEnd, { capture: true, passive: false });
    return () => {
      stop();
      container.removeEventListener('pointerdown', onPointerDown, capture);
      container.removeEventListener('pointermove', onPointerMove, capture);
      container.removeEventListener('pointerup', stop, capture);
      container.removeEventListener('pointercancel', stop, capture);
      container.removeEventListener('contextmenu', onContextMenu, capture);
      container.removeEventListener('touchend', onTouchEnd, capture);
    };
  }, [containerRef, enabled]);
}
