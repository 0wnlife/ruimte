import type { EnvironmentManageAction, EnvironmentState, EnvironmentStatus } from '@ruimte/contracts';
import type { CliHome, Mount } from './boot.ts';

export type { EnvironmentState, EnvironmentStatus };
export type EnvironmentAction = 'start' | 'stop' | 'restart' | EnvironmentManageAction;

/* A host folder the machine asks an environment to have inside, at a POSIX path the machine chose (`shareInside`). */
export interface EnvironmentShare {
    host: string;
    inside: string;
}

/* The project an environment is asked about. */
export interface EnvironmentTarget {
    // Empty when the machine asks about an instance no project lives in yet.
    projectId: string;
    // The project folder on the machine, or its path inside for a project that lives in `instance`.
    folder: string;
    // The instance (`instances`) a project lives in; absent for a folder on the machine.
    instance?: string;
    // The config folders of the CLIs' accounts on this machine, which a provider makes available at `inside`, by a copy
    // or a mount, so a CLI there signs in as Ruimte's account does here. Only folders that exist.
    shares: readonly EnvironmentShare[];
}

/* One agent CLI Ruimte drives, as its provider describes it. */
export interface AgentCli {
    kind: string;
    title: string;
    // The name its launches start it by, looked for on the PATH inside.
    executable: string;
    home: CliHome | null;
}

/* The agent CLIs and their accounts, known once the providers are; the environments are made before them. */
export interface EnvironmentAgents {
    clis(): readonly AgentCli[];
    // The line that installs a CLI inside, or null when Ruimte knows none. Asked only where it is used, since it may search the PATH of this machine.
    installLine(kind: string): string | null;
    // Every account's config folder on this machine, the default accounts' included, with the kind of CLI it is for.
    accountFolders(): readonly { kind: string; folder: string }[];
}

/*
 * One kind of environment, as an extension defines it (`defineEnvironment`): how to tell its state, start and stop it,
 * the command that runs a program inside, and which host folders it shows there. Everything else is the machine's.
 */
export interface EnvironmentProvider {
    readonly id: string;
    // Moves each time the extension defines it again (a restart, a new version), so a placement of the one before is dropped.
    readonly instance: number;
    readonly title: string;
    readonly description: string;
    // The exec prefix hands the rest to a shell as one string (`ssh host`), so the command inside goes quoted into one argument.
    readonly joinsArguments: boolean;
    // What it can do beyond start, stop and restart; `control` is only asked for one of these when it is listed.
    readonly actions: readonly EnvironmentManageAction[];
    // `host`: its loopback is the machine's (a container on the host network), so nothing is relayed.
    network(target: EnvironmentTarget): Promise<'isolated' | 'host'>;
    detect(target: EnvironmentTarget): Promise<boolean>;
    status(target: EnvironmentTarget): Promise<{ state: EnvironmentState; detail?: string }>;
    control(target: EnvironmentTarget, action: EnvironmentAction): Promise<void>;
    exec(target: EnvironmentTarget, options: { tty: boolean }): Promise<string[]>;
    mounts(target: EnvironmentTarget): Promise<Mount[]>;
    // The instances a project can live in (running containers, ssh hosts); null for a provider that lists none, which
    // supports only folders on the machine it mounts.
    readonly instances: (() => Promise<EnvironmentInstance[]>) | null;
}

/* One instance as its provider lists it. */
export interface EnvironmentInstance {
    id: string;
    title: string;
    detail?: string;
}

/* Where the providers come from: the extension host, which adds and drops them as extensions start and stop. */
export interface EnvironmentProviders {
    environments(): readonly EnvironmentProvider[];
    onEnvironmentsChanged(listener: () => void): () => void;
}

/* What an environment is while a control runs: going away for a stop or a remove, coming up for the rest. */
export function controlState(action: EnvironmentAction): 'starting' | 'stopping' {
    return action === 'stop' || action === 'remove' ? 'stopping' : 'starting';
}
