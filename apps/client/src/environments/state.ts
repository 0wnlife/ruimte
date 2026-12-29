import { shownPath, type EnvironmentInfo, type EnvironmentManageAction, type EnvironmentStatus } from '@ruimte/contracts';
import i18next from 'i18next';
import { create } from 'zustand';
import { dropEndpoint, endpointKey } from '@/state/keys';

/*
 * Where each project's terminals and agents run: on the machine, or in an environment an extension defines.
 * The machine keeps the binding and the state; this is only what it last said, by `endpointKey(endpointId, projectId)`.
 */
interface EnvironmentsState {
    statuses: Record<string, EnvironmentStatus>;
    // The environments each machine last listed, by endpoint id, for what each one's provider can do beyond start and stop.
    listed: Record<string, EnvironmentInfo[]>;
    setStatus(endpointId: string, status: EnvironmentStatus): void;
    setListed(endpointId: string, environments: EnvironmentInfo[]): void;
    forget(endpointId: string): void;
}

export const useEnvironments = create<EnvironmentsState>((set, get) => ({
    statuses: {},
    listed: {},
    setStatus(endpointId, status) {
        set({ statuses: { ...get().statuses, [endpointKey(endpointId, status.projectId)]: status } });
    },
    setListed(endpointId, environments) {
        set({ listed: { ...get().listed, [endpointId]: environments } });
    },
    forget(endpointId) {
        const listed = Object.fromEntries(Object.entries(get().listed).filter(([id]) => id !== endpointId));
        set({ statuses: dropEndpoint(get().statuses, endpointId), listed });
    }
}));

export function environmentStatusOf(endpointId: string, projectId: string): EnvironmentStatus | null {
    return useEnvironments.getState().statuses[endpointKey(endpointId, projectId)] ?? null;
}

/* The name a person reads: the title its provider gave, or its id where the machine did not list it. */
export function environmentTitle(endpointId: string, environment: string): string {
    return useEnvironments.getState().listed[endpointId]?.find((each) => each.id === environment)?.title ?? environment;
}

/* What an environment holds that goes with it, as the machine said it. */
export type EnvironmentLosses = Pick<EnvironmentStatus, 'accountsCopied' | 'worktreesInside' | 'discardRefused'>;

// More than these make the question too long to read.
const NAMED_WORKTREES = 5;

/* What a rebuild or removal costs, for the question before it. */
export function manageWarning(action: EnvironmentManageAction, { accountsCopied = false, worktreesInside = [] }: EnvironmentLosses): string {
    const lost = [i18next.t(`shell:environment.${action}.description`)];

    if (worktreesInside.length > 0) {
        const names = worktreesInside.slice(0, NAMED_WORKTREES).map(shownPath).join(', ');
        const rest = worktreesInside.length - NAMED_WORKTREES;

        lost.push(rest > 0 ? i18next.t('shell:environment.worktreesAndMore', { names, rest }) : i18next.t('shell:environment.worktrees', { names }));
    }
    if (accountsCopied) {
        lost.push(i18next.t('shell:environment.conversations'));
    }

    return lost.join(' ');
}

export type EnvironmentControlAction = 'start' | 'stop' | 'restart';
export type EnvironmentAction = EnvironmentControlAction | EnvironmentManageAction;

/* What the provider of an environment the machine listed can do beyond start and stop; nothing for one it did not list. */
export function providedActions(endpointId: string, environment: string | null): ReadonlySet<EnvironmentManageAction> {
    const info = environment === null ? undefined : useEnvironments.getState().listed[endpointId]?.find((each) => each.id === environment);
    return new Set(info?.actions ?? []);
}

/*
 * What a person may ask of the environment now. Nothing while the project runs on the machine, and nothing
 * while it stops or a start of Ruimte's own runs, since the machine takes one ask at a time. An unknown state offers every
 * way out. A rebuild or removal only where its provider has one (`provided`).
 */
export function offeredActions(status: EnvironmentStatus | null, provided: ReadonlySet<EnvironmentManageAction> = new Set()): ReadonlySet<EnvironmentAction> {
    if (status === null || status.environment === null) {
        return new Set();
    }
    if (status.busy === true) {
        return new Set();
    }
    const settled = (actions: EnvironmentAction[]): ReadonlySet<EnvironmentAction> => new Set([...actions, ...provided]);
    switch (status.state) {
        case 'stopped':
            return settled(['start']);
        case 'starting':
            return new Set(['stop']);
        case 'running':
            return settled(['stop', 'restart']);
        case 'stopping':
            return new Set();
        case 'failed':
            return settled(['start', 'restart']);
        case 'unknown':
            return settled(['start', 'stop', 'restart']);
    }
}

/* The ones that say they fit this project first, each part in the machine's order. */
export function orderedEnvironments(environments: readonly EnvironmentInfo[], fitting: readonly string[]): EnvironmentInfo[] {
    const fits = new Set(fitting);
    return [...environments.filter((environment) => fits.has(environment.id)), ...environments.filter((environment) => !fits.has(environment.id))];
}
