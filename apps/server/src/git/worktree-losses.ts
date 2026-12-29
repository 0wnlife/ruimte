import { orAbsent } from '../disk/fs-error.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { gitFolderOf } from '../disk/machine-start.ts';
import { mapLimited } from '../map-limited.ts';
import { currentGit, gitNative, gitReaches, notStarted } from './executor.ts';
import { GitError, gitOrThrow, READ_ONLY_GIT, runGit } from './run.ts';
import type { LocatedWorktree } from './worktree-places.ts';
import { countOwnSubmoduleCommits, populatedSubmodules } from './worktree-submodules.ts';
import { changesIn, type Worktrees } from './worktrees.ts';

// Each of them starts several programs inside.
const MAX_AT_ONCE = 4;

/* What a worktree holds that goes with the environment it is in. */
export interface WorktreeLoss {
    path: string;
    changed: number;
    untracked: number;
    commits: number;
    operation: string | null;
}

/*
 * The worktrees of a repository that exist only in the environment git runs in, and which hold work nothing outside it has. The
 * repository itself is on this machine, so a commit stays as long as a branch, a tag or a remote leads to it: git drops one
 * that only the worktree's own HEAD had. Throws when git cannot say, which is not the same as nothing to lose.
 */
export async function worktreeLosses(
    worktrees: Pick<Worktrees, 'located' | 'operationIn' | 'sets'>,
    repo: string,
    isCopy: (path: string) => boolean
): Promise<{ looked: string[]; withWork: WorktreeLoss[] }> {
    const { main, entries } = await worktrees.located(repo);
    const gone = entries.filter((entry) => !entry.prunable && (readInsideOnly(entry.path) !== null || isCopy(entry.path)));

    for (const entry of entries) {
        // One of another environment stays there, whatever happens to this one.
        if (entry.prunable || entry.standing.kind !== 'hidden' || entry.standing.known === 'environment') {
            continue;
        }
        if (entry.standing.known === 'unanswered') {
            throw new GitError(
                'worktree-elsewhere',
                `it did not say whether the worktree ${entry.printed} is in it, or was not asked because git lists too many worktrees.`
            );
        }
        // The path it goes by here may be that of an older worktree in the register, so only one found on the machine is told by it.
        if (entry.standing.known === 'closed' || gone.includes(entry)) {
            throw new GitError('worktree-elsewhere', `git does not reach the worktree ${entry.printed}.`);
        }
    }

    const there = gone.filter((entry) => entry.standing.kind === 'there');
    const staying = [main, ...entries.filter((entry) => entry.standing.kind === 'there' && !there.includes(entry)).map((entry) => entry.path)];
    const losses = await mapLimited(there, MAX_AT_ONCE, async (entry): Promise<WorktreeLoss> => {
        const [changes, commits, inSubmodules, operation] = await Promise.all([
            changesIn(entry.path, await worktrees.sets.nestedIn(entry.path)),
            looseCommits(main, entry),
            countOwnSubmoduleCommits(entry.path, staying),
            worktrees.operationIn(entry.path)
        ]);

        return { path: entry.path, ...changes, commits: commits + inSubmodules, operation };
    });

    return {
        looked: there.map(({ path }) => path),
        withWork: losses.filter(({ changed, untracked, commits, operation }) => changed + untracked + commits > 0 || operation !== null)
    };
}

/* The commits only the HEAD of a worktree leads to. */
async function looseCommits(main: string, { head }: LocatedWorktree): Promise<number> {
    // Git writes zeros for the HEAD of a branch without a commit.
    if (head === null || /^0+$/.test(head)) {
        return 0;
    }

    return Number.parseInt(await gitOrThrow(['rev-list', '--count', head, '--not', '--branches', '--tags', '--remotes'], main), 10);
}

/*
 * Every repository of a project folder whose worktrees may be in the environment git runs in: the one the folder is in, those
 * directly in it, also in a folder the panel leaves out, and `named`, each with its submodules. Unlike the panel's list it
 * throws when git cannot say.
 */
export async function repositoriesInside(folder: string, named: readonly string[]): Promise<string[]> {
    const { fs } = currentGit();
    const below = (await fs.names(folder)).filter(({ kind, name }) => kind === 'directory' && name !== '.git').map(({ name }) => fs.path.join(folder, name));
    const checkouts = await mapLimited(below, MAX_AT_ONCE, async (path) => ((await orAbsent(fs.lstat(fs.path.join(path, '.git')))) === null ? null : path));
    // A repository the environment does not show has no worktree there, and one that is gone from this machine is asked nothing.
    const others = await mapLimited(named, MAX_AT_ONCE, async (path) => (gitReaches(path) && (await orAbsent(fs.stat(path))) !== null ? path : null));
    const tops = await mapLimited(
        [folder, ...checkouts, ...others].filter((path) => path !== null),
        MAX_AT_ONCE,
        repositoryOf
    );
    const found = [...new Set(tops.filter((top) => top !== null))];
    const inner = await mapLimited(found, MAX_AT_ONCE, async (top) => (await populatedSubmodules(top)).map((path) => fs.path.join(top, path)));

    return [...new Set([...found, ...inner.flat()])];
}

/* The top of the repository a folder is in; null when there is none, or none in the environment. A git that fails throws, since that is neither. */
async function repositoryOf(folder: string): Promise<string | null> {
    const gitFolder = await gitFolderOf(folder);

    if (gitFolder !== null && !gitReaches(gitFolder)) {
        return null;
    }

    const { code, stdout, stderr } = await runGit(['rev-parse', '--show-toplevel'], folder, { env: { ...READ_ONLY_GIT, LC_ALL: 'C' } });

    if (code === 0) {
        return gitNative(stdout.trim());
    }
    // Without a git folder here there is none to find, whether git is there to say so or not. Any other failure is no answer.
    if (gitFolder === null && (stderr.includes('not a git repository') || stderr === notStarted('git'))) {
        return null;
    }

    throw new GitError('git-failed', `git cannot read the repository of ${folder}: ${stderr.trim() || 'it gave no reason'}`);
}
