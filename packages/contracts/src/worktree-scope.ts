import type { GitRepo } from './git.ts';

/*
 * Whether a worktree of this folder can be a set: the folder holds a repository beside the one it is in, or is in none
 * and holds at least one. A submodule never counts, since the worktree of the repository holding it has it.
 */
export function makesSet(repos: readonly GitRepo[]): boolean {
    const own = repos.filter((repo) => repo.kind !== 'submodule');

    return own.length > 1 || own.some((repo) => repo.kind === 'nested');
}
