import type { MenuFacts } from '@/commands/menu-context';
import { useDocument } from '@/state/document';

declare module '@/commands/menu-context' {
    interface MenuFacts {
        /* The main canvas on screen: worked on as a whole, or through the canvas on it that has the focus. */
        mainCanvas: 'focused' | 'member-focused' | null;
    }
}

export function mainCanvasFacts(): Pick<MenuFacts, 'mainCanvas'> {
    const { plane } = useDocument.getState();

    return { mainCanvas: plane === null ? null : plane.focused === null ? 'focused' : 'member-focused' };
}
