import { createListeners } from '@/listeners';

/*
 * Where every cell of the grid stands on screen, by what `cellIdOf` (`state/places.ts`) calls it, which is mostly the view it holds. A browser page is parked outside
 * the React tree and moved into place by hand, since a <webview> that changes parent reloads, so the one
 * layer that parks pages asks here where a cell is.
 */
const cells = new Map<string, HTMLElement>();
const listeners = createListeners();

/* Tells the listeners a cell moved; a splitter drag and a resize say so from outside. */
export const cellsMoved = listeners.notify;

/* Fires when a cell arrives, leaves or changes size, which a splitter drag does without any state. */
export const subscribeCells = listeners.subscribe;

/* The cell's body, which is the box under its toolbar and the box a camera is measured against. */
export function registerCell(cellId: string, element: HTMLElement | null): void {
    if (element === null) {
        cells.delete(cellId);
    } else {
        cells.set(cellId, element);
    }
    cellsMoved();
}

export function cellElement(cellId: string): HTMLElement | null {
    return cells.get(cellId) ?? null;
}
