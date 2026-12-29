import type { Mount } from './boot.ts';

/* How a program gets into an environment. */
export interface InsideExec {
    readonly title: string;
    readonly pipe: readonly string[];
    readonly joinsArguments: boolean;
}

/* What a process started inside needs, settled once the environment is ready. */
export interface Placement extends InsideExec {
    // The project it was made ready for, whose choices say which accounts sign in there.
    readonly projectId: string;
    readonly environment: string;
    readonly tty: readonly string[];
    // Every folder both as the provider named it and as its real path, since a lookup compares real paths.
    readonly mounts: readonly Mount[];
    // The PATH of a login shell inside, which a program Ruimte starts there without a shell gets too.
    readonly path: string;
    // The executables of the CLIs that PATH finds.
    readonly clis: ReadonlySet<string>;
    // Whether every account folder the machine asked for is inside.
    readonly sharesSignIn: boolean;
    /*
     * Keeps the way back to the machine (hooks, context, MCP) open for one process until it calls what this answers, also
     * once the placement itself is gone: a process stays where it is when a project is bound elsewhere or a status fails.
     */
    holdRelay(): () => void;
}

/* Where a start runs: on the machine, inside a ready environment, or nowhere, with the reason. */
export type PlaceLookup = { kind: 'machine' } | { kind: 'inside'; placement: Placement; cwd: string } | { kind: 'blocked'; reason: string };
