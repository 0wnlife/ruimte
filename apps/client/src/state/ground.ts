import type { WorkspaceStores } from '@/state/workspace-stores';

/* The canvas that holds what stands on the main canvas itself, open here with an editor to put something on. */
export interface OpenGround {
    stores: WorkspaceStores;
    viewId: string;
}

/* What `main-canvas/ground.ts` answers for the modules under it, which know no main canvas. */
interface GroundReach {
    /* Whether what a person adds without naming a canvas goes on the main canvas itself. */
    takes(): boolean;
    /* The ground of the main canvas on screen, made when it has none, with the focus. Null when it did not open or the person left. */
    open(): Promise<OpenGround | null>;
}

let reach: GroundReach | null = null;

export function provideGround(provided: GroundReach | null): void {
    reach = provided;
}

export function addsToGround(): boolean {
    return reach?.takes() === true;
}

export function openGround(): Promise<OpenGround | null> {
    return reach?.open() ?? Promise.resolve(null);
}
