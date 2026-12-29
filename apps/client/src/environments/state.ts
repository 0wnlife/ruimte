import type { EnvironmentInfo, EnvironmentStatus } from '@ruimte/contracts';
import { create } from 'zustand';
import { dropEndpoint, endpointKey } from '@/state/keys';

/*
 * Where each project's terminals and agents run: on the machine, or in an environment an extension defines.
 * The machine keeps the binding and the state; this is only what it last said, by `endpointKey(endpointId, projectId)`.
 */
interface EnvironmentsState {
    statuses: Record<string, EnvironmentStatus>;
    setStatus(endpointId: string, status: EnvironmentStatus): void;
    forget(endpointId: string): void;
}

export const useEnvironments = create<EnvironmentsState>((set, get) => ({
    statuses: {},
    setStatus(endpointId, status) {
        set({ statuses: { ...get().statuses, [endpointKey(endpointId, status.projectId)]: status } });
    },
    forget(endpointId) {
        set({ statuses: dropEndpoint(get().statuses, endpointId) });
    }
}));

export function environmentStatusOf(endpointId: string, projectId: string): EnvironmentStatus | null {
    return useEnvironments.getState().statuses[endpointKey(endpointId, projectId)] ?? null;
}

export type EnvironmentAction = 'start' | 'stop' | 'restart';

/*
 * What a person may ask of the environment now. Nothing while the project runs on the machine, and nothing
 * while it stops or a start of Ruimte's own runs, since the machine takes one ask at a time. An unknown state offers every way out.
 */
export function offeredActions(status: EnvironmentStatus | null): ReadonlySet<EnvironmentAction> {
    if (status === null || status.environment === null) {
        return new Set();
    }
    if (status.busy === true) {
        return new Set();
    }
    switch (status.state) {
        case 'stopped':
            return new Set(['start']);
        case 'starting':
            return new Set(['stop']);
        case 'running':
            return new Set(['stop', 'restart']);
        case 'stopping':
            return new Set();
        case 'failed':
            return new Set(['start', 'restart']);
        case 'unknown':
            return new Set(['start', 'stop', 'restart']);
    }
}

/* The ones that say they fit this project first, each part in the machine's order. */
export function orderedEnvironments(environments: readonly EnvironmentInfo[], fitting: readonly string[]): EnvironmentInfo[] {
    const fits = new Set(fitting);
    return [...environments.filter((environment) => fits.has(environment.id)), ...environments.filter((environment) => !fits.has(environment.id))];
}
