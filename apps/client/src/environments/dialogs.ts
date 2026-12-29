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
