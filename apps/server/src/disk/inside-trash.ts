import { posix } from 'node:path';
import { PRIVATE_DIR, PROJECT_DIR } from '@ruimte/contracts';
import { ProjectFsError, type ProjectFs } from './project-fs.ts';

/*
 * What a person deleted from a project inside an environment, kept there. A project's folder and its worktree roots may
 * each lie on a file system of their own, which no rename crosses, so each root keeps a trash under itself. An entry
 * goes into a folder of its own, named by when it was deleted, so a name is never taken.
 */

/* The name of a trash in the private folder it lies in. */
export const INSIDE_TRASH = 'trash';
const TRASH = [PROJECT_DIR, PRIVATE_DIR, INSIDE_TRASH] as const;

export const INSIDE_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const HOLDER = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3}Z)-[0-9a-f]{8}$/;

export function insideTrashOf(root: string): string {
    return posix.join(root, ...TRASH);
}

function holderName(now: number): string {
    return `${new Date(now).toISOString().replaceAll(':', '-')}-${crypto.randomUUID().slice(0, 8)}`;
}

/* When the entry of a trash was deleted, or null for a name no trash here gave. */
function deletedAt(name: string): number | null {
    const named = HOLDER.exec(name);

    return named === null ? null : Date.parse(`${named[1]}T${named[2]}:${named[3]}:${named[4]}`);
}

/* The trash of a root when every folder down to it is a plain one: a link on the way would lead a move or a removal elsewhere. */
async function plainTrash(fs: ProjectFs, root: string, make: boolean): Promise<string | null> {
    let current = root;

    for (const name of TRASH) {
        current = posix.join(current, name);
        if (make) {
            await fs.mkdir(current, { recursive: false }).catch((e: unknown) => {
                if (!(e instanceof ProjectFsError && e.code === 'exists')) {
                    throw e;
                }
            });
        }

        const entry = await fs.lstat(current).catch((e: unknown) => {
            if (e instanceof ProjectFsError && e.code === 'not-found') {
                return null;
            }
            throw e;
        });

        if (entry?.kind !== 'directory') {
            return null;
        }
    }

    return current;
}

/* Moves an entry of `root` into that root's trash. */
export async function moveToInsideTrash(fs: ProjectFs, root: string, path: string, now = Date.now()): Promise<void> {
    const trash = await plainTrash(fs, root, true);

    if (trash === null) {
        throw new ProjectFsError('not-a-directory', `${insideTrashOf(root)} is not a plain folder, so nothing is moved into it`);
    }

    const holder = posix.join(trash, holderName(now));

    await fs.mkdir(holder, { recursive: false });
    await fs.rename(path, posix.join(holder, posix.basename(path)), { noReplace: true });
}

/* Removes what was deleted from a root longer ago than the retention. */
export async function sweepInsideTrash(fs: ProjectFs, root: string, now: number): Promise<void> {
    const trash = await plainTrash(fs, root, false);

    if (trash === null) {
        return;
    }
    for (const { name, kind } of await fs.list(trash)) {
        const at = deletedAt(name);

        if (at !== null && kind === 'directory' && at <= now - INSIDE_TRASH_RETENTION_MS) {
            await fs.deleteTree(posix.join(trash, name));
        }
    }
}
