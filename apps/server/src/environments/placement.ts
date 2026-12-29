import type { Mount } from './boot.ts';

/* What a process started inside needs, settled once the environment is ready. */
export interface Placement {
    readonly environment: string;
    readonly title: string;
    readonly tty: readonly string[];
    readonly pipe: readonly string[];
    readonly joinsArguments: boolean;
    readonly mounts: readonly Mount[];
    // The PATH of a login shell inside, which a program Ruimte starts there without a shell gets too.
    readonly path: string;
    // The executables of the CLIs that PATH finds.
    readonly clis: ReadonlySet<string>;
    // Whether every account folder the machine asked for is inside.
    readonly sharesSignIn: boolean;
}

/* Where a folder's processes run: on the machine, inside a ready environment, or nowhere until a person starts it. */
export type PlaceLookup = { kind: 'machine' } | { kind: 'inside'; placement: Placement; cwd: string } | { kind: 'blocked'; reason: string };
