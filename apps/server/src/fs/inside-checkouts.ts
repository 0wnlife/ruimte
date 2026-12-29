import { orAbsent } from '../disk/fs-error.ts';
import type { ProjectFs } from '../disk/project-fs.ts';

// Far past the folders between a worktree root and a worktree, which are the parts of a branch name.
const SEARCHED_FOLDERS = 2000;

async function isCheckout(fs: ProjectFs, folder: string): Promise<boolean> {
    return (await orAbsent(fs.lstat(fs.path.join(folder, '.git')))) !== null;
}

/*
 * Whether an entry below a worktree root is a whole worktree, or a folder that holds one, such as `feature` for the branch
 * `feature/x`. It goes with the work in it that is not committed, so it is removed as a worktree and never as a folder. What
 * lies in a worktree is a file or folder of it, also with a repository of its own. A folder too large to look through counts.
 */
export async function holdsWorktree(fs: ProjectFs, root: string, entry: string): Promise<boolean> {
    if ((await fs.lstat(entry)).kind !== 'directory') {
        return false;
    }
    for (let above = entry; above !== root;) {
        above = fs.path.dirname(above);
        if (await isCheckout(fs, above)) {
            return false;
        }
    }

    const folders = [entry];

    for (const folder of folders) {
        if (folders.length > SEARCHED_FOLDERS || (await isCheckout(fs, folder))) {
            return true;
        }
        // Every name, since a worktree under one this machine cannot spell would go along unseen.
        for (const { name, kind } of await fs.names(folder, { whole: true })) {
            if (kind === 'directory') {
                folders.push(fs.path.join(folder, name));
            }
        }
    }

    return false;
}
