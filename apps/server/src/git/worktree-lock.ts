import { bestEffort } from '../best-effort.ts';
import { orUnseen } from '../disk/fs-error.ts';
import { mapLimited } from '../map-limited.ts';
import { currentGit, gitNative, gitPaths } from './executor.ts';
import type { Listed } from './refs.ts';
import { readRepoText } from './repo-files.ts';
import { gitOrThrow, runGit } from './run.ts';
import { MAX_POINTER } from './worktree-places.ts';

const MAX_AT_ONCE = 8;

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

/* Locks a worktree that has no lock yet, by the path git writes for it. Not with `worktree add --lock`, whose reason an older git does not take. */
export async function lockWorktree(main: string, printed: string): Promise<void> {
    try {
        await gitOrThrow(['worktree', 'lock', '--reason', LOCK_REASON, printed], main);
    } catch (error) {
        // A listing may have been first.
        if ((await heldLock(main, { lock: null, printed }).catch(() => null)) === null) {
            throw error;
        }
    }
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

/* The locks of a repository, by the `.git` file of each worktree. */
type Locks = ReadonlyMap<string, 'ruimte' | 'other'>;

/* Who locked a worktree. A git before 2.31 names no lock in its list, so without one there the files of git are read. */
export async function heldLock(main: string, { lock, printed }: Pick<Listed, 'lock' | 'printed'>, locks = () => readLocks(main)): Promise<Listed['lock']> {
    return lock ?? (await locks()).get(fromFolder(main, `${printed}/.git`)) ?? null;
}

export async function readLocks(main: string): Promise<Locks> {
    const paths = gitPaths();
    const common = (await gitOrThrow(['rev-parse', '--git-common-dir'], main)).trim();
    const folder = paths.join(fromFolder(main, common), 'worktrees');
    const found = await mapLimited((await orUnseen(currentGit().fs.names(folder))) ?? [], MAX_AT_ONCE, async ({ name }) => {
        const own = paths.join(folder, name);
        // A process inside writes these files, so one that cannot be read is no reason to know nothing of the others.
        const pointer = await readRepoText(paths.join(own, 'gitdir'), MAX_POINTER).catch(() => null);

        if (pointer === null) {
            return [];
        }

        const lock = await readRepoText(paths.join(own, 'locked'), MAX_POINTER).then(
            (reason) => (reason === null ? null : lockOf(reason)),
            () => 'other' as const
        );

        return lock === null ? [] : [[fromFolder(own, pointer.trim()), lock] as const];
    });

    return new Map(found.flat());
}

function fromFolder(folder: string, path: string): string {
    const paths = gitPaths();

    return paths.isAbsolute(path) ? gitNative(path) : paths.resolve(folder, path);
}
