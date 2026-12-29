import type { EnvironmentManageAction } from '@ruimte/contracts';
import { defineBehaviors } from '@/commands/behavior';
import type { CommandMoment } from '@/commands/moment';
import { controlEnvironment, environmentProject, machineHasEnvironments, machineManagesEnvironments } from '@/environments/actions';
import { environmentDialog, manageEnvironmentDialog } from '@/environments/dialogs';
import { environmentStatusOf, environmentTitle, offeredActions, providedActions, type EnvironmentAction } from '@/environments/state';

function offersEnvironments(moment: CommandMoment): boolean {
    if (!moment.inWorkspace || moment.scratch) {
        return false;
    }
    const open = environmentProject();
    return open !== null && machineHasEnvironments(open.endpointId);
}

/* The palette cannot grey a row, so one that cannot act now is not offered. */
function offers(action: EnvironmentAction): (moment: CommandMoment) => boolean {
    return (moment) => {
        const open = environmentProject();
        if (!offersEnvironments(moment) || open === null) {
            return false;
        }
        const status = environmentStatusOf(open.endpointId, open.projectId);
        const provided = machineManagesEnvironments(open.endpointId) ? providedActions(open.endpointId, status?.environment ?? null) : new Set<never>();
        return offeredActions(status, provided).has(action);
    };
}

/* Asks first: a rebuild and a removal both take what was installed inside with them. */
function askToManage(action: EnvironmentManageAction): void {
    const owner = environmentProject();
    const status = owner === null ? null : environmentStatusOf(owner.endpointId, owner.projectId);
    if (owner === null || status === null || status.environment === null) {
        return;
    }
    const { environment, accountsCopied = false } = status;
    manageEnvironmentDialog.set({ owner, environment, title: environmentTitle(owner.endpointId, environment), action, accountsCopied });
}

export const ENVIRONMENT_BEHAVIORS = defineBehaviors({
    'environment-choose': { run: () => environmentDialog.set(true), offered: offersEnvironments },
    'environment-start': { run: () => void controlEnvironment('start'), offered: offers('start') },
    'environment-stop': { run: () => void controlEnvironment('stop'), offered: offers('stop') },
    'environment-restart': { run: () => void controlEnvironment('restart'), offered: offers('restart') },
    'environment-rebuild': { run: () => askToManage('rebuild'), offered: offers('rebuild') },
    'environment-remove': { run: () => askToManage('remove'), offered: offers('remove') }
});
