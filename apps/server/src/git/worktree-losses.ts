import { readInsideOnly } from '../disk/inside-path.ts';
import { currentGit } from './executor.ts';
import { GitError, gitOrThrow } from './run.ts';
import type { LocatedWorktree } from './worktree-places.ts';
import { countOwnSubmoduleCommits } from './worktree-submodules.ts';
import { changesIn, type Worktrees } from './worktrees.ts';

/* What a worktree holds that goes with the environment it is in. */
export interface WorktreeLoss {
    path: string;
    changed: number;
    untracked: number;
    commits: number;
    operation: string | null;
}

/*
 * The worktrees of a repository that exist only in the environment git runs in and hold work nothing outside it has. The
 * repository itself is on this machine, so a commit stays as long as a branch, a tag or a remote leads to it: git drops one
 * that only the worktree's own HEAD had. Throws when git cannot say, which is not the same as nothing to lose.
 */
export async function worktreeLosses(
    worktrees: Pick<Worktrees, 'located' | 'operationIn' | 'sets'>,
    repo: string,
    isCopy: (path: string) => boolean
): Promise<WorktreeLoss[]> {
    const { main, entries } = await worktrees.located(repo);

    if (isCopy(main) || readInsideOnly(main) !== null) {
        throw new GitError('git-failed', `the repository of ${repo} is itself only inside.`);
    }

    const gone = entries.filter((entry) => !entry.prunable && (readInsideOnly(entry.path) !== null || isCopy(entry.path)));
    const unseen = gone.find((entry) => entry.standing.kind === 'hidden');

    if (unseen !== undefined) {
        throw new GitError('worktree-elsewhere', `git does not reach the worktree ${readInsideOnly(unseen.path)?.path ?? unseen.path}.`);
    }

    const there = gone.filter((entry) => entry.standing.kind === 'there');
    const staying = [main, ...entries.filter((entry) => entry.standing.kind === 'there' && !there.includes(entry)).map((entry) => entry.path)];
    const losses = await Promise.all(
        there.map(async (entry): Promise<WorktreeLoss> => {
            const [changes, commits, inSubmodules, operation] = await Promise.all([
                changesIn(entry.path, await worktrees.sets.nestedIn(entry.path)),
                looseCommits(main, entry),
                countOwnSubmoduleCommits(entry.path, staying),
                worktrees.operationIn(entry.path)
            ]);

            return { path: entry.path, ...changes, commits: commits + inSubmodules, operation };
        })
    );

    return losses.filter(({ changed, untracked, commits, operation }) => changed + untracked + commits > 0 || operation !== null);
}

/* The commits only the HEAD of a worktree leads to. */
async function looseCommits(main: string, { head }: LocatedWorktree): Promise<number> {
    // Git writes zeros for the HEAD of a branch without a commit.
    if (head === null || /^0+$/.test(head)) {
        return 0;
    }

    return Number.parseInt(await gitOrThrow(['rev-list', '--count', head, '--not', '--branches', '--tags', '--remotes'], main), 10);
}

/* Whether git runs where the work of this project does, and not for a repository that belongs to another place. */
export function runsFor(project: string): boolean {
    const { place } = currentGit().fs;

    return place.kind === 'mounted' && place.id === project;
}
