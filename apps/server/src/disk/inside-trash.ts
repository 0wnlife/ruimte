import { PRIVATE_DIR, PROJECT_DIR } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { orAbsent, ProjectFsError } from './fs-error.ts';
import { moveInside } from './move-inside.ts';
import type { ProjectFs } from './project-fs.ts';

/*
 * What a person deleted where only an environment has it, kept there. Two worktree roots may lie on file systems of their
 * own, which a rename does not cross, so each root keeps a trash under itself. An entry goes into a folder of its own,
 * named by when it was deleted, so a name is never taken. What lies there past the retention goes with the next delete,
 * never on a clock.
 */

/* The name of a trash in the private folder it lies in. */
const INSIDE_TRASH = 'trash';
const TRASH = [PROJECT_DIR, PRIVATE_DIR, INSIDE_TRASH] as const;

export const INSIDE_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const HOLDER = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3}Z)-[0-9a-f]{8}$/;

export function insideTrashOf(fs: ProjectFs, root: string): string {
    return fs.path.join(root, ...TRASH);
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
        current = fs.path.join(current, name);
        if (make) {
            await fs.mkdir(current, { recursive: false }).catch((e: unknown) => {
                if (!(e instanceof ProjectFsError && e.code === 'exists')) {
                    throw e;
                }
            });
        }

        const entry = await orAbsent(fs.lstat(current));

        if (entry?.kind !== 'directory') {
            return null;
        }
    }

    return current;
}

/* Moves an entry of `root` into that root's trash, and lets go of what lay there long enough. */
export async function moveToInsideTrash(fs: ProjectFs, root: string, path: string, now = Date.now()): Promise<void> {
    const trash = await plainTrash(fs, root, true);

    if (trash === null) {
        throw new ProjectFsError('not-a-directory', `${insideTrashOf(fs, root)} is not a plain folder, so nothing is moved into it`);
    }

    // A root may be a checkout itself, whose git would list the trash as work that is not committed.
    await fs.write(fs.path.join(trash, '.gitignore'), new TextEncoder().encode('*\n'), { atomic: false });

    const holder = fs.path.join(trash, holderName(now));

    await fs.mkdir(holder, { recursive: false });
    await moveInside(fs, path, fs.path.join(holder, fs.path.basename(path)));
    await bestEffort('old trash inside an environment', sweepInsideTrash(fs, root, now));
}

/* Removes what was deleted from a root longer ago than the retention. */
async function sweepInsideTrash(fs: ProjectFs, root: string, now: number): Promise<void> {
    const trash = await plainTrash(fs, root, false);

    if (trash === null) {
        return;
    }
    for (const { name, kind } of await fs.names(trash)) {
        const at = deletedAt(name);

        if (at !== null && kind === 'directory' && at <= now - INSIDE_TRASH_RETENTION_MS) {
            await fs.deleteTree(fs.path.join(trash, name));
        }
    }
}
