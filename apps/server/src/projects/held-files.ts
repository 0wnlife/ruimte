import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { withCreateParent } from '../disk/create-parent.ts';

type HeldFolder = Parameters<Parameters<typeof withCreateParent>[3]>[0];

/* A file over the most its reader takes, which was not read. */
export class FileTooLarge extends Error {
    readonly size: number;

    constructor(path: string, size: number, limit: number) {
        super(`${path} is larger than ${limit} bytes`);
        this.size = size;
    }
}

/*
 * The bytes of the file `open` opens, or null where there is none. Only of a regular file, up to `maxBytes`, and never
 * waiting: a fifo under the name would hold a plain open until something writes to it.
 */
export function readRegularFile(path: string, open: (flags: number) => number, maxBytes = Number.POSITIVE_INFINITY): Buffer | null {
    let descriptor: number;

    try {
        descriptor = open(constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return null;
        }

        throw error;
    }

    try {
        const info = fstatSync(descriptor);

        if (!info.isFile()) {
            throw new Error(`${path} is not a file`);
        }
        if (info.size > maxBytes) {
            throw new FileTooLarge(path, info.size, maxBytes);
        }

        return readFileSync(descriptor);
    } finally {
        closeSync(descriptor);
    }
}

/* `heldFiles().readBytes` for a caller that cannot wait. The file has to be there, since a missing folder on the way is made. */
export function readHeldNow(root: string, path: string, maxBytes: number): Buffer | null {
    const parts = relative(root, path).split(sep);
    const name = parts.pop()!;

    return withCreateParent(root, statSync(root), parts, (folder) => readRegularFile(path, (flags) => folder.open(name, flags, 0), maxBytes));
}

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
    const readBytes = (path: string, maxBytes?: number): Promise<Buffer | null> =>
        inFolderOf(root, path, (folder, name) => readRegularFile(path, (flags) => folder.open(name, flags, 0), maxBytes));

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
