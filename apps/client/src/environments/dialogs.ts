import { lazyDialog } from '@adecore/ui';
import { createFlagState } from '@/registry/dialog-state';
import type { DialogContribution } from '@/registry/dialogs';

/* "Choose Environment…" for the project on screen. */
export const environmentDialog = createFlagState();

const EnvironmentDialog = lazyDialog(
    () => import('@/environments/EnvironmentDialog'),
    'EnvironmentDialog',
    environmentDialog.store,
    (state) => state.open
);

export const ENVIRONMENT_DIALOGS: readonly DialogContribution[] = [{ id: 'environment-choose', surface: 'dialog', component: EnvironmentDialog }];
