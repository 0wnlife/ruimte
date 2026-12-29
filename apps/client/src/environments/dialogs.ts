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

/* What the project it is asked for has copied into its environment. */
export const copiesDialog = createDialogState<EnvironmentOwner>();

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

const CopiesDialog = lazyDialog(
    () => import('@/environments/CopiesDialog'),
    'CopiesDialog',
    copiesDialog.store,
    (state) => state.request !== null
);

export const ENVIRONMENT_DIALOGS: readonly DialogContribution[] = [
    { id: 'environment-choose', surface: 'dialog', component: EnvironmentDialog },
    { id: 'environment-manage', surface: 'dialog', component: ManageEnvironmentDialog },
    { id: 'environment-copies', surface: 'dialog', component: CopiesDialog }
];
