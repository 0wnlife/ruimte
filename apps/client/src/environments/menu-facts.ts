import type { EnvironmentManageAction } from '@ruimte/contracts';
import type { MenuFacts } from '@/commands/menu-context';
import { environmentProject, machineHasEnvironments, machineManagesEnvironments } from '@/environments/actions';
import { environmentStatusOf, offeredActions, providedActions, type EnvironmentAction } from '@/environments/state';

declare module '@/commands/menu-context' {
    interface MenuFacts {
        /* The project on screen may run in an environment: its machine knows them. */
        environments: boolean;
        /* What the environment it is bound to may be asked now; empty while it runs on the machine. */
        environmentActions: ReadonlySet<EnvironmentAction>;
        /* It is bound to an environment, so its start, stop and restart have a place. */
        environmentBound: boolean;
        /* What the provider of the environment it is bound to can do beyond start and stop, on a machine that asks it. */
        environmentManages: ReadonlySet<EnvironmentManageAction>;
    }
}

export function environmentFacts(): Pick<MenuFacts, 'environments' | 'environmentActions' | 'environmentBound' | 'environmentManages'> {
    const open = environmentProject();
    if (open === null || !machineHasEnvironments(open.endpointId)) {
        return { environments: false, environmentActions: new Set(), environmentBound: false, environmentManages: new Set() };
    }
    const status = environmentStatusOf(open.endpointId, open.projectId);
    const manages = machineManagesEnvironments(open.endpointId)
        ? providedActions(open.endpointId, status?.environment ?? null)
        : new Set<EnvironmentManageAction>();
    return {
        environments: true,
        environmentActions: offeredActions(status, manages),
        environmentBound: status?.environment != null,
        environmentManages: manages
    };
}
