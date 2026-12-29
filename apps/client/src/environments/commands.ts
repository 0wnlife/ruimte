import { defineBehaviors } from '@/commands/behavior';
import type { CommandMoment } from '@/commands/moment';
import { controlEnvironment, environmentProject, machineHasEnvironments } from '@/environments/actions';
import { environmentDialog } from '@/environments/dialogs';
import { environmentStatusOf, offeredActions, type EnvironmentAction } from '@/environments/state';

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
        return offersEnvironments(moment) && open !== null && offeredActions(environmentStatusOf(open.endpointId, open.projectId)).has(action);
    };
}

export const ENVIRONMENT_BEHAVIORS = defineBehaviors({
    'environment-choose': { run: () => environmentDialog.set(true), offered: offersEnvironments },
    'environment-start': { run: () => void controlEnvironment('start'), offered: offers('start') },
    'environment-stop': { run: () => void controlEnvironment('stop'), offered: offers('stop') },
    'environment-restart': { run: () => void controlEnvironment('restart'), offered: offers('restart') }
});
