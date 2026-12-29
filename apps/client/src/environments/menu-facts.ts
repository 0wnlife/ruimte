import type { MenuFacts } from '@/commands/menu-context';
import { environmentProject, machineHasEnvironments } from '@/environments/actions';
import { environmentStatusOf, offeredActions, type EnvironmentAction } from '@/environments/state';

declare module '@/commands/menu-context' {
    interface MenuFacts {
        /* The project on screen may run in an environment: its machine knows them. */
        environments: boolean;
        /* What the environment it is bound to may be asked now; empty while it runs on the machine. */
        environmentActions: ReadonlySet<EnvironmentAction>;
        /* It is bound to an environment, so its start, stop and restart have a place. */
        environmentBound: boolean;
    }
}

export function environmentFacts(): Pick<MenuFacts, 'environments' | 'environmentActions' | 'environmentBound'> {
    const open = environmentProject();
    if (open === null || !machineHasEnvironments(open.endpointId)) {
        return { environments: false, environmentActions: new Set(), environmentBound: false };
    }
    const status = environmentStatusOf(open.endpointId, open.projectId);
    return { environments: true, environmentActions: offeredActions(status), environmentBound: status?.environment != null };
}
