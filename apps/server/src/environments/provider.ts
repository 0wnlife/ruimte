import type { CliHome, Mount } from './boot.ts';

export type EnvironmentState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' | 'unknown';
export type EnvironmentAction = 'start' | 'stop' | 'restart';

/* A host folder the machine asks an environment to show inside, at a POSIX path the machine chose (`shareInside`). */
export interface EnvironmentShare {
    host: string;
    inside: string;
}

/* The project an environment is asked about. */
export interface EnvironmentTarget {
    projectId: string;
    folder: string;
    // The config folders of the CLIs' accounts on this machine, which a provider that binds folders shows at `inside`, so
    // a CLI there signs in as Ruimte's account does here. Only folders that exist.
    shares: readonly EnvironmentShare[];
}

/* One agent CLI Ruimte drives, as its provider describes it. */
export interface EnvironmentCli {
    kind: string;
    title: string;
    // The name its launches start it by, looked for on the PATH inside.
    executable: string;
    home: CliHome | null;
}

/* The agent CLIs and their accounts, known once the providers are; the environments are made before them. */
export interface EnvironmentAgents {
    clis(): readonly EnvironmentCli[];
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
    // `host`: its loopback is the machine's (a container on the host network), so nothing is relayed.
    network(target: EnvironmentTarget): Promise<'isolated' | 'host'>;
    detect(target: EnvironmentTarget): Promise<boolean>;
    status(target: EnvironmentTarget): Promise<{ state: EnvironmentState; detail?: string }>;
    control(target: EnvironmentTarget, action: EnvironmentAction): Promise<void>;
    exec(target: EnvironmentTarget, options: { tty: boolean }): Promise<string[]>;
    mounts(target: EnvironmentTarget): Promise<Mount[]>;
}

/* Where the providers come from: the extension host, which adds and drops them as extensions start and stop. */
export interface EnvironmentProviders {
    environments(): readonly EnvironmentProvider[];
    onEnvironmentsChanged(listener: () => void): () => void;
}

export interface EnvironmentStatus {
    projectId: string;
    environment: string | null;
    state: EnvironmentState;
    // Whether processes started now run inside: running, with its relay and hooks in place.
    ready: boolean;
    detail?: string;
}

/* What an environment is while a control runs: going away for a stop, coming up for the rest. */
export function controlState(action: EnvironmentAction): 'starting' | 'stopping' {
    return action === 'stop' ? 'stopping' : 'starting';
}
