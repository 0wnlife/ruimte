import { makesSet, type GitRepo } from '@ruimte/contracts';
import { useState } from 'react';
import { useProjectRepos } from '@/controllers/git-repos';
import { useEndpointId } from '@/state/current-endpoint';
import { useMachineAnswers } from '@/transport/features';

/* What a new worktree is of: the repository of the project folder, or every repository of it on one branch. */
export type WorktreeScope = 'repository' | 'set';

/* The scopes a person can pick, the first one the default. Empty on a machine that makes no set of a folder without a repository of its own. */
export function worktreeScopes(can: { repository: boolean; set: boolean }): readonly WorktreeScope[] {
    return [...(can.repository ? (['repository'] as const) : []), ...(can.set ? (['set'] as const) : [])];
}

export interface WorktreeScopeChoice {
    scopes: readonly WorktreeScope[];
    /* The picked scope, or the default; null while `scopes` is empty. */
    scope: WorktreeScope | null;
    /* Null goes back to the default. */
    setScope(scope: WorktreeScope | null): void;
    /* The repositories a set takes, a submodule left to the one that holds it. */
    repos: readonly GitRepo[];
    /* The folder holds more repositories than the machine lists, so it refuses a set of them. */
    tooMany: boolean;
}

/*
 * What a worktree of this folder can be of. `isOwn` says which repository counts as the folder's own; before the
 * machine listed any, and in a folder without one, that scope stays, so the machine says why it cannot be made.
 * `sets` is false where only one repository will do.
 */
export function useWorktreeScope(folder: string | null, isOwn: (repo: GitRepo) => boolean, sets = true): WorktreeScopeChoice {
    const makesSets = useMachineAnswers(useEndpointId(), 'git.worktreeSetAdd');
    const { repos, truncated } = useProjectRepos(folder);
    const [picked, setScope] = useState<WorktreeScope | null>(null);
    const offersSets = sets && makesSets;
    const scopes = worktreeScopes({ repository: repos.length === 0 || repos.some(isOwn), set: offersSets && !truncated && makesSet(repos) });

    return {
        scopes,
        scope: picked !== null && scopes.includes(picked) ? picked : (scopes[0] ?? null),
        setScope,
        repos: repos.filter((repo) => repo.kind !== 'submodule'),
        tooMany: offersSets && truncated
    };
}
