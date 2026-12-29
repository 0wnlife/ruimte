import type { MenuContext } from '@/commands/menu-context';

const ZOOMABLE: readonly NonNullable<MenuContext['view']>[] = ['canvas', 'drawing', 'diagram'];

export function zoomable(context: MenuContext): boolean {
    return context.mainCanvas === 'focused' || (context.view !== null && ZOOMABLE.includes(context.view));
}

/* The close command has something to close in the window: the main canvas on screen, else the cell with the focus. */
export function closesInWindow(context: MenuContext): boolean {
    return context.mainCanvas !== null || context.cells > 0;
}

export function worktreeChat(context: MenuContext): boolean {
    return context.workspace && context.folder && !context.scratch;
}

export function desktop(context: MenuContext): boolean {
    return context.host === 'desktop';
}

export function onCanvas(context: MenuContext): boolean {
    return context.view === 'canvas';
}

/* On a canvas, or on a main canvas whether or not a canvas on it has the focus. */
export function onSomeCanvas(context: MenuContext): boolean {
    return context.mainCanvas !== null || onCanvas(context);
}

export function severalCells(context: MenuContext): boolean {
    return context.cells > 1;
}

/* An editor has the keyboard, so a row that acts on one can do something. */
export function editorAvailable(context: MenuContext): boolean {
    return context.editorAvailable;
}

export function hosted(context: MenuContext): boolean {
    return context.tabs.hosted;
}
