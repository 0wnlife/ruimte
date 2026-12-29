import machinePaths, { posix, type win32 } from 'node:path';

/* The path functions of one kind of path: POSIX ones, or the machine's own. */
export type PathFlavor = typeof posix | typeof win32;

/*
 * The flavor an absolute path is in. A folder inside an environment is POSIX on every machine, and no resolved folder of
 * a Windows machine starts with a slash, so a path says it itself and is never joined in the flavor of another.
 */
export function pathsOf(path: string, machine: PathFlavor = machinePaths): PathFlavor {
    return path.startsWith('/') ? posix : machine;
}
