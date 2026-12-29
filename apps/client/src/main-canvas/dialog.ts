import { lazyDialog } from '@adecore/ui';
import { createDialogState } from '@/registry/dialog-state';
import type { DialogContribution } from '@/registry/dialogs';

/* The main canvas a person names, by its id. */
export const renameMainCanvasDialog = createDialogState<string>();

/* What a main canvas that ends does with the nodes of its own, and what the person says to it. */
export interface EndMainCanvasRequest {
    name: string;
    /* The chats that go on in Chats, by name. */
    goesOn: readonly string[];
    /* What closes, with the programs a terminal still runs. */
    closes: readonly { id: string; name: string; programs: readonly string[] }[];
    /* Whether texts or lines go as well. */
    writing: boolean;
    /* How many agents stop along with the ones that opened them. */
    agents: number;
    answer(yes: boolean): void;
}

export const endMainCanvasDialog = createDialogState<EndMainCanvasRequest>();

const EndMainCanvasDialog = lazyDialog(
    () => import('@/main-canvas/EndMainCanvasDialog'),
    'EndMainCanvasDialog',
    endMainCanvasDialog.store,
    (state) => state.request !== null
);

const RenameMainCanvasDialog = lazyDialog(
    () => import('@/main-canvas/RenameMainCanvasDialog'),
    'RenameMainCanvasDialog',
    renameMainCanvasDialog.store,
    (state) => state.request !== null
);

export const MAIN_CANVAS_DIALOGS: readonly DialogContribution[] = [
    { id: 'main-canvas-rename', surface: 'dialog', component: RenameMainCanvasDialog },
    { id: 'main-canvas-end', surface: 'dialog', component: EndMainCanvasDialog }
];
