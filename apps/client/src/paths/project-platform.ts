/*
 * The platform whose paths a project's own paths follow. A project that lives inside an environment has POSIX paths
 * whatever the machine runs, so a Windows machine's backslashes never split or join one of them.
 */
export function projectPlatform(location: object | null | undefined, machinePlatform: string | null): string | null {
    return location === null || location === undefined ? machinePlatform : 'linux';
}

/*
 * The folders a project inside an environment owns there: its own folder and the root its worktrees go under, as the
 * machine jails its file guest to them. The machine decides that root per instance and folder (beside it, under the
 * home inside, or where a person chose) and names it in the project's location; only a machine from before that is
 * taken at its old default, `<parent>/worktree/<name>`.
 */
export function insideRootsOf(folder: string, worktreeRoot?: string): string[] {
    const trimmed = trimSlashes(folder);
    if (worktreeRoot !== undefined) {
        return [trimmed, trimSlashes(worktreeRoot)];
    }
    const cut = trimmed.lastIndexOf('/');
    const parent = cut <= 0 ? '' : trimmed.slice(0, cut);
    return [trimmed, `${parent}/worktree/${trimmed.slice(cut + 1)}`];
}

function trimSlashes(folder: string): string {
    return folder.length > 1 ? folder.replace(/\/+$/, '') : folder;
}

/* Whether a POSIX path lies in one of those folders, the folder itself included. */
export function isInsideRoots(roots: readonly string[], path: string): boolean {
    return roots.some((root) => path === root || path.startsWith(root === '/' ? '/' : `${root}/`));
}
