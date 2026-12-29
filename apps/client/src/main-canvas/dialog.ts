import { lazyDialog } from '@adecore/ui';
import { createDialogState } from '@/registry/dialog-state';
import type { DialogContribution } from '@/registry/dialogs';

/* The main canvas a person names, by its id. */
export const renameMainCanvasDialog = createDialogState<string>();

const RenameMainCanvasDialog = lazyDialog(
    () => import('@/main-canvas/RenameMainCanvasDialog'),
    'RenameMainCanvasDialog',
    renameMainCanvasDialog.store,
    (state) => state.request !== null
);

export const MAIN_CANVAS_DIALOGS: readonly DialogContribution[] = [{ id: 'main-canvas-rename', surface: 'dialog', component: RenameMainCanvasDialog }];
