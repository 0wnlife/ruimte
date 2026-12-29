import { lazyDialog } from '@adecore/ui';
import type { EnvironmentManageAction } from '@ruimte/contracts';
import type { EnvironmentOwner } from '@/environments/actions';
import { createDialogState, createFlagState } from '@/registry/dialog-state';
import type { DialogContribution } from '@/registry/dialogs';

/* "Choose Environment…" for the project on screen. */
export const environmentDialog = createFlagState();

/* The question before an environment is rebuilt or removed: which one it was asked about, the name a person reads and whether it has the accounts as a copy. */
export const manageEnvironmentDialog = createDialogState<{
    owner: EnvironmentOwner;
    environment: string;
    title: string;
    action: EnvironmentManageAction;
    accountsCopied: boolean;
}>();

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

const ManageEnvironmentDialog = lazyDialog(
    () => import('@/environments/ManageEnvironmentDialog'),
    'ManageEnvironmentDialog',
    manageEnvironmentDialog.store,
    (state) => state.request !== null
);

export const ENVIRONMENT_DIALOGS: readonly DialogContribution[] = [
    { id: 'environment-choose', surface: 'dialog', component: EnvironmentDialog },
    { id: 'environment-manage', surface: 'dialog', component: ManageEnvironmentDialog }
];

/* Opened from the start screen, so it is the window's, not a workspace's. */
export const ENVIRONMENT_WINDOW_DIALOGS: readonly DialogContribution[] = [{ id: 'open-in-environment', surface: 'dialog', component: OpenInEnvironmentDialog }];
