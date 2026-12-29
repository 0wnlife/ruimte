import { lazyDialog } from '@adecore/ui';
import type { EnvironmentOwner } from '@/environments/actions';
import { createDialogState, createFlagState } from '@/registry/dialog-state';
import type { DialogContribution } from '@/registry/dialogs';

/* "Choose Environment…" for the project on screen. */
export const environmentDialog = createFlagState();

/* The question before an environment is removed: whose, and the name a person reads. */
export const removeEnvironmentDialog = createDialogState<{ owner: EnvironmentOwner; title: string }>();

const EnvironmentDialog = lazyDialog(
    () => import('@/environments/EnvironmentDialog'),
    'EnvironmentDialog',
    environmentDialog.store,
    (state) => state.open
);

const RemoveEnvironmentDialog = lazyDialog(
    () => import('@/environments/RemoveEnvironmentDialog'),
    'RemoveEnvironmentDialog',
    removeEnvironmentDialog.store,
    (state) => state.request !== null
);

export const ENVIRONMENT_DIALOGS: readonly DialogContribution[] = [
    { id: 'environment-choose', surface: 'dialog', component: EnvironmentDialog },
    { id: 'environment-remove', surface: 'dialog', component: RemoveEnvironmentDialog }
];
