/*
 * The platform whose paths a project's own paths follow. A project that lives inside an environment has POSIX paths
 * whatever the machine runs, so a Windows machine's backslashes never split or join one of them.
 */
export function projectPlatform(location: object | null | undefined, machinePlatform: string | null): string | null {
    return location === null || location === undefined ? machinePlatform : 'linux';
}

/*
 * The folders a project inside an environment owns there: its own folder and the roots its worktrees go under, which
 * the machine decides per instance and names in the project's location.
 */
export function insideRootsOf(folder: string, worktreeRoots: readonly string[] = []): string[] {
    return [folder, ...worktreeRoots].map(trimSlashes);
}

function trimSlashes(folder: string): string {
    return folder.length > 1 ? folder.replace(/\/+$/, '') : folder;
}

/* Whether a POSIX path lies in one of those folders, the folder itself included. */
export function isInsideRoots(roots: readonly string[], path: string): boolean {
    return roots.some((root) => path === root || path.startsWith(root === '/' ? '/' : `${root}/`));
}
