import { defineBehaviors } from '@/commands/behavior';
import type { CommandMoment } from '@/commands/moment';
import { controlEnvironment, environmentProject, machineHasEnvironments, machineManagesEnvironments } from '@/environments/actions';
import { environmentDialog, removeEnvironmentDialog } from '@/environments/dialogs';
import { environmentStatusOf, offeredActions, providedActions, useEnvironments, type EnvironmentAction } from '@/environments/state';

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

/* Asks first: a removal takes what was installed inside with it. */
function askToRemove(): void {
    const owner = environmentProject();
    const environment = owner === null ? null : (environmentStatusOf(owner.endpointId, owner.projectId)?.environment ?? null);
    if (owner === null || environment === null) {
        return;
    }
    const title = useEnvironments.getState().listed[owner.endpointId]?.find((each) => each.id === environment)?.title ?? environment;
    removeEnvironmentDialog.set({ owner, title });
}

export const ENVIRONMENT_BEHAVIORS = defineBehaviors({
    'environment-choose': { run: () => environmentDialog.set(true), offered: offersEnvironments },
    'environment-start': { run: () => void controlEnvironment('start'), offered: offers('start') },
    'environment-stop': { run: () => void controlEnvironment('stop'), offered: offers('stop') },
    'environment-restart': { run: () => void controlEnvironment('restart'), offered: offers('restart') },
    'environment-rebuild': { run: () => void controlEnvironment('rebuild'), offered: offers('rebuild') },
    'environment-remove': { run: askToRemove, offered: offers('remove') }
});
