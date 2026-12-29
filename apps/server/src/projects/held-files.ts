import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, readFileSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { withCreateParent } from '../disk/create-parent.ts';

type HeldFolder = Parameters<Parameters<typeof withCreateParent>[3]>[0];

/* Runs `work` in the folder of `path`, opened from `root` down without following a link and held until it is done. */
async function inFolderOf<T>(root: string, path: string, work: (folder: HeldFolder, name: string) => T): Promise<T> {
    const base = await realpath(root);
    const parts = relative(root, path).split(sep);
    const name = parts.pop()!;

    return withCreateParent(base, await stat(base), parts, (folder) => work(folder, name));
}

/*
 * The files below one folder, for a write nobody looks at. Any process that writes in the folder can put a link in the
 * way between a check and the write, so there is no check by name: every part of the path is opened, never through a
 * link, and what was opened is what is read, written or removed. A link in the way fails with `isLinkInTheWay`.
 */
export function heldFiles(root: string) {
    const readBytes = (path: string): Promise<Buffer | null> =>
        inFolderOf(root, path, (folder, name) => {
            let descriptor: number;

            try {
                // Nonblocking, so a fifo under the name does not wait for a writer.
                descriptor = folder.open(name, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0), 0);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                    return null;
                }

                throw error;
            }

            try {
                if (!fstatSync(descriptor).isFile()) {
                    throw new Error(`${path} is not a file`);
                }

                return readFileSync(descriptor);
            } finally {
                closeSync(descriptor);
            }
        });

    return {
        /* The bytes of a file, or null where there is none. */
        readBytes,
        read: async (path: string): Promise<string | null> => (await readBytes(path))?.toString('utf8') ?? null,

        /* Puts a whole file under the name, so a crash leaves the old one or the new one. */
        write: (path: string, content: string | Uint8Array, mode = 0o644): Promise<void> =>
            inFolderOf(root, path, (folder, name) => {
                const temporary = `${name}.${randomUUID()}.tmp`;

                try {
                    const descriptor = folder.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);

                    try {
                        writeFileSync(descriptor, content);
                        fsyncSync(descriptor);
                    } finally {
                        closeSync(descriptor);
                    }

                    folder.rename(temporary, name);
                    folder.sync();
                } finally {
                    folder.remove(temporary);
                }
            }),

        remove: (path: string): Promise<void> =>
            inFolderOf(root, path, (folder, name) => {
                folder.remove(name);
                folder.sync();
            }),

        /* Gives an entry another name in its own folder. */
        rename: (path: string, to: string): Promise<void> =>
            inFolderOf(root, path, (folder, name) => {
                folder.rename(name, basename(to));
                folder.sync();
            }),

        /* Makes a folder and those above it that are missing. */
        makeFolder: (path: string): Promise<void> => inFolderOf(root, join(path, 'entry'), () => undefined)
    };
}

/* Whether opening failed on a link, a file where a folder belongs, or a folder that was swapped. */
export function isLinkInTheWay(error: unknown): boolean {
    return ['ELOOP', 'ENOTDIR', 'ESTALE'].includes((error as NodeJS.ErrnoException).code ?? '');
}
