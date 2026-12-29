import { lazyDialog } from '@adecore/ui';
import type { EnvironmentOwner } from '@/environments/actions';
import { createDialogState, createFlagState } from '@/registry/dialog-state';
import type { DialogContribution } from '@/registry/dialogs';

/* "Choose Environment…" for the project on screen. */
export const environmentDialog = createFlagState();

/* The question before an environment is removed: whose, and the name a person reads. */
export const removeEnvironmentDialog = createDialogState<{ owner: EnvironmentOwner; title: string }>();

/* "Open in environment" on a machine: a project whose folder lives inside an instance of an environment. */
export const openInEnvironmentDialog = createDialogState<{ endpointId: string }>();

const OpenInEnvironmentDialog = lazyDialog(
    () => import('@/environments/OpenInEnvironmentDialog'),
    'OpenInEnvironmentDialog',
    openInEnvironmentDialog.store,
    (state) => state.request !== null
);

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

/* Opened from the start screen, so it is the window's, not a workspace's. */
export const ENVIRONMENT_WINDOW_DIALOGS: readonly DialogContribution[] = [{ id: 'open-in-environment', surface: 'dialog', component: OpenInEnvironmentDialog }];
