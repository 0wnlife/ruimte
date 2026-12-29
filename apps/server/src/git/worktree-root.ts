import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, parse, posix, resolve } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { homeFolder } from '@ruimte/service/home';
import { realOfNearest, realOrSelf } from '../disk/real-path.ts';
import { folderKey } from './checkpoints.ts';

type WorktreeRootCheck = { root: string } | { refusal: 'root-refused' | 'not-a-folder'; message: string };

/* Whether this process may create in the nearest folder that exists on the way up from a path; null when what is there is no folder. */
async function nearestFolderWritable(path: string): Promise<boolean | null> {
    let current = path;
    for (;;) {
        const found = await stat(current).catch(() => null);
        if (found !== null) {
            if (!found.isDirectory()) {
                return null;
            }

            return await access(current, constants.W_OK).then(
                () => true,
                () => false
            );
        }
        const parent = dirname(current);
        if (parent === current) {
            return null;
        }
        current = parent;
    }
}

/*
 * Whether a folder may hold the checkouts of every worktree on this machine. Never the root of the disk, the
 * person's home folder or anything of `$RUIMTE_HOME` except its own `worktrees`; it has to be a folder that is
 * writable now or can be made.
 */
export async function checkWorktreeRoot(path: string, home: string, userHome: string = homedir()): Promise<WorktreeRootCheck> {
    if (!isAbsolute(path)) {
        return { refusal: 'root-refused', message: 'The worktree folder has to be an absolute path' };
    }
    const wanted = resolve(path);
    const writable = await nearestFolderWritable(wanted);
    if (writable === null) {
        return { refusal: 'not-a-folder', message: `${path} is not a folder and cannot be made` };
    }
    // Compared on real paths, so a link into the data folder is not a way around it.
    const real = await realOfNearest(wanted);
    if (real === parse(real).root) {
        return { refusal: 'root-refused', message: 'The worktree folder cannot be the root of the disk' };
    }
    if (real === (await realOrSelf(userHome))) {
        return { refusal: 'root-refused', message: 'The worktree folder cannot be your home folder' };
    }
    const realHome = await realOrSelf(home);
    if (isWithin(realHome, real) && !isWithin(homeFolder(realHome, 'worktrees'), real)) {
        return { refusal: 'root-refused', message: "The worktree folder cannot be inside Ruimte's own data folder" };
    }
    if (!writable) {
        return { refusal: 'not-a-folder', message: `${path} cannot be written to` };
    }
    return { root: wanted };
}

/*
 * Where the worktrees of a repository inside an environment go: below `root` when a person chose one for that
 * environment (named like the machine's, so two repositories of one name stay apart), else beside the repository as
 * `<its folder>/worktree/<its name>`, so they stay on the same volume and inside the environment's jail. POSIX, as
 * every path inside is; the branch's folder goes below it.
 */
export function insideWorktreeFolder(main: string, root: string | null = null): string {
    return root === null ? posix.join(posix.dirname(main), 'worktree', posix.basename(main)) : posix.join(root, folderKey(main));
}
