import { bestEffort } from '../best-effort.ts';
import { orUnseen } from '../disk/fs-error.ts';
import { currentGit, gitNative, gitPaths } from './executor.ts';
import type { Listed } from './refs.ts';
import { readRepoText } from './repo-files.ts';
import { gitOrThrow, runGit } from './run.ts';

/*
 * Git's own lock on a worktree, which every one Ruimte makes has, so it goes only when someone means it to. Any cleanup of
 * git forgets one whose folder it does not find, such as one on a drive that is not there or one that exists only inside an
 * environment when git runs on the machine, and no git works in it after that.
 */

// How Ruimte knows its own lock again, so locks that are out there keep this start whatever the rest says.
const OWN_LOCK = 'Locked by Ruimte: ';

/* What git answers whoever moves or removes such a worktree with git itself. Without a quote, which git would write differently in its list. */
const LOCK_REASON = `${OWN_LOCK}git must not forget this worktree where its folder is not found. To move or remove it with git, run git worktree unlock on it first.`;

export function lockOf(reason: string): 'ruimte' | 'other' {
    return reason.startsWith(OWN_LOCK) ? 'ruimte' : 'other';
}

/* Locks a worktree, by the path git writes for it. Not with `worktree add --lock`, whose reason an older git does not take. */
export async function lockWorktree(main: string, printed: string): Promise<void> {
    await gitOrThrow(['worktree', 'lock', '--reason', LOCK_REASON, printed], main);
}

/* Runs what removes a worktree with Ruimte's own lock off, and puts it back when that fails. The lock of anyone else stays. */
export async function withoutLock(main: string, entry: Listed, work: () => Promise<unknown>): Promise<void> {
    if ((await heldLock(main, entry)) !== 'ruimte') {
        await work();
        return;
    }

    try {
        await runGit(['worktree', 'unlock', entry.printed], main);
        await work();
    } catch (error) {
        await bestEffort(`Locking ${entry.printed} again`, lockWorktree(main, entry.printed));
        throw error;
    }
}

/* Who locked a worktree. A git before 2.31 names no lock in its list, so without one there its own file is read. */
export async function heldLock(main: string, { lock, printed }: Listed): Promise<Listed['lock']> {
    if (lock !== null) {
        return lock;
    }

    const paths = gitPaths();
    const from = (folder: string, path: string): string => (paths.isAbsolute(path) ? gitNative(path) : paths.resolve(folder, path));
    const common = (await gitOrThrow(['rev-parse', '--git-common-dir'], main)).trim();
    const folder = paths.join(from(main, common), 'worktrees');

    for (const { name } of (await orUnseen(currentGit().fs.names(folder))) ?? []) {
        const own = paths.join(folder, name);
        const pointer = (await readRepoText(paths.join(own, 'gitdir')))?.trim();

        if (pointer !== undefined && from(own, pointer) === from(main, `${printed}/.git`)) {
            const reason = await readRepoText(paths.join(own, 'locked'));

            return reason === null ? null : lockOf(reason);
        }
    }

    return null;
}
