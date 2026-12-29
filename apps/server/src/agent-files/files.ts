import { constants, open, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { ToolRefusal } from '@adecore/agents/context';
import { isWithin } from '@adecore/utils/path';
import { outsidePath } from '../agent-calls/project-paths.ts';
import { tempFolders } from '../disk/agent-folders.ts';
import { READ_CHUNK, type ProjectFs } from '../disk/project-fs.ts';
import { realOrNull } from '../disk/real-path.ts';
import type { ImageFiles } from './visual-images.ts';

/* A file the caller may hand a tool, open, which its user reads from and closes. */
export interface OpenedFile {
    /* The real path of what was judged: on the machine what the handle has open, inside an environment the path there. */
    path: string;
    size: number;
    /* At most `into.length` bytes from `position`, and how many there were before its end. */
    read(into: Buffer, position?: number): Promise<number>;
    close(): Promise<void>;
}

/* The files of a project that lives inside an environment: its file system there, its path and its roots there, real. */
interface InsideFiles {
    fs: ProjectFs;
    folder: string;
    roots: readonly string[];
}

function openedOn(path: string, size: number, handle: FileHandle): OpenedFile {
    return { path, size, read: (into, position = 0) => readOpened(handle, into, position), close: () => handle.close() };
}

/* At most `into.length` bytes of a file inside from `position`, read through the port a chunk at a time. */
async function readInside(fs: ProjectFs, path: string, into: Buffer, position: number): Promise<number> {
    let length = 0;

    while (length < into.length) {
        const chunk = await fs.read(path, { offset: position + length, length: Math.min(READ_CHUNK, into.length - length) });

        into.set(chunk, length);
        length += chunk.length;
        if (chunk.length === 0) {
            break;
        }
    }

    return length;
}

/* At most `into.length` bytes of an open file from `position`, and how many there were before its end. */
export async function readOpened(handle: FileHandle, into: Buffer, position = 0): Promise<number> {
    let length = 0;

    while (length < into.length) {
        const { bytesRead } = await handle.read(into, length, into.length - length, position + length);

        if (bytesRead === 0) {
            break;
        }

        length += bytesRead;
    }

    return length;
}

/*
 * The real path of what the handle has open, read off the descriptor, so a link swapped in after the
 * open changes nothing. Windows has no `/dev/fd`: there the named path must still be the open file.
 */
async function openedPath(handle: FileHandle, resolved: string): Promise<string | null> {
    if (process.platform !== 'win32') {
        return realOrNull(`/dev/fd/${handle.fd}`);
    }

    const real = await realOrNull(resolved);

    if (real === null) {
        return null;
    }

    const [opened, named] = await Promise.all([handle.stat(), stat(real)]);

    return opened.dev === named.dev && opened.ino === named.ino ? real : null;
}

/*
 * The folders a tool reads a file from that an agent names: the project folder, the worktrees of its
 * repository, the caller's own folders under `$RUIMTE_HOME` and the system temp folder, the same ones a
 * device takes a file from (`checkDevicePath`). A file is opened once and judged on the real path of
 * what was opened, and read from that same handle, so a symlink inside one of them that leads out is
 * refused even when it appears after a check, and `/tmp` matches `/private/tmp`. A picture a tool hands
 * back may also come from the folders the machine keeps its shots in.
 */
export class AgentFiles {
    // Null for a caller whose project lives inside an environment, whose relative paths mean nothing on the machine.
    private readonly folder: string | null;
    private readonly roots: readonly string[];
    private readonly pictureRoots: readonly string[];
    private readonly inside: InsideFiles | null;

    constructor(folder: string | null, roots: readonly string[], pictureRoots: readonly string[] = roots, inside: InsideFiles | null = null) {
        this.folder = folder;
        this.roots = roots;
        this.pictureRoots = pictureRoots;
        this.inside = inside;
    }

    /*
     * For a caller whose project lives inside an environment: its files are there, and a path it names is a path there,
     * which on the machine may be another file with the same name. An absolute path under the caller's own folders on the
     * machine is read there; every other one resolves against the project's path inside and is read through the
     * environment's file system, held to the project and its worktrees there past every link. No temp folder counts
     * inside, and a picture a tool of the machine handed back still comes from the machine.
     */
    static async inside(
        fs: ProjectFs,
        folder: string,
        worktrees: readonly string[],
        callerFolders: readonly string[],
        shotFolders: readonly string[] = []
    ): Promise<AgentFiles> {
        const real = async (paths: readonly string[]) => [
            ...new Set((await Promise.all(paths.map(realOrNull))).filter((root): root is string => root !== null))
        ];
        const insideRoots = [
            ...new Set(
                (await Promise.all([folder, ...worktrees].map((path) => fs.realpath(path).catch(() => null)))).filter((root): root is string => root !== null)
            )
        ];
        const roots = await real(callerFolders);

        return new AgentFiles(null, roots, [...new Set([...roots, ...(await real(shotFolders))])], { fs, folder, roots: insideRoots });
    }

    static async of(folder: string, worktrees: readonly string[], callerFolders: readonly string[], shotFolders: readonly string[] = []): Promise<AgentFiles> {
        const named = [folder, ...worktrees, ...callerFolders, ...tempFolders()];
        const real = async (paths: readonly string[]) => [
            ...new Set((await Promise.all(paths.map(realOrNull))).filter((root): root is string => root !== null))
        ];
        const roots = await real(named);

        return new AgentFiles(folder, roots, [...new Set([...roots, ...(await real(shotFolders))])]);
    }

    /* A regular file the caller may hand a tool, resolved against the project folder unless absolute; the caller closes its handle. */
    open(path: string): Promise<OpenedFile> {
        return this.openInside(path, this.roots);
    }

    /* At most `into.length` bytes of a file the caller may hand a tool, and how many there were. */
    async read(path: string, into: Buffer): Promise<number> {
        const file = await this.open(path);

        try {
            return await file.read(into);
        } finally {
            await file.close();
        }
    }

    /* The bytes of a png a tool handed back, or null when it is gone, too large or outside the folders a picture may come from. */
    async picture(path: string, maxBytes: number): Promise<Buffer | null> {
        const file = await this.openInside(path, this.pictureRoots).catch((e: unknown) => {
            if (e instanceof ToolRefusal) {
                return null;
            }

            throw e;
        });

        if (file === null) {
            return null;
        }

        try {
            if (file.size > maxBytes) {
                return null;
            }

            const bytes = Buffer.alloc(file.size);

            return bytes.subarray(0, await file.read(bytes));
        } finally {
            await file.close();
        }
    }

    /* What a page's local images are read through: only inside the same folders, a path outside them read as one this process may not read. */
    images(): ImageFiles {
        const inside = async <T>(path: string, take: () => Promise<T>): Promise<T> => {
            try {
                return await take();
            } catch (e) {
                if (e instanceof ToolRefusal && e.code === 'path-outside') {
                    throw Object.assign(new Error(e.message), { code: 'EACCES' });
                }

                if (e instanceof ToolRefusal) {
                    throw Object.assign(new Error(`${path} is no file`), { code: 'ENOENT' });
                }

                throw e;
            }
        };

        return {
            size: (path) =>
                inside(path, async () => {
                    const file = await this.open(path);
                    await file.close();

                    return file.size;
                }),
            read: (path, into) => inside(path, () => this.read(path, into))
        };
    }

    private async openInside(path: string, roots: readonly string[]): Promise<OpenedFile> {
        if (this.folder === null && (!isAbsolute(path) || !roots.some((root) => isWithin(root, resolve(path))))) {
            if (this.inside === null) {
                throw new ToolRefusal(
                    'files-inside-environment',
                    `${path} is a file inside the environment your project lives in, and Ruimte hands no file from there to a tool; give its text instead`
                );
            }

            return this.openThere(this.inside, path);
        }
        const resolved = this.folder === null ? resolve(path) : resolve(this.folder, path);
        const notFile = () => new ToolRefusal('bad-path', `${resolved} is no file; a path is resolved against the project folder unless it is absolute`);
        // Nonblocking, so a fifo planted under the name opens without waiting for a writer, and is then refused.
        const handle = await open(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);

        if (handle === null) {
            throw notFile();
        }

        try {
            const info = await handle.stat();
            const real = info.isFile() ? await openedPath(handle, resolved) : null;

            if (real === null) {
                throw notFile();
            }

            if (!roots.some((root) => isWithin(root, real))) {
                throw new ToolRefusal(
                    'path-outside',
                    `${await outsidePath(resolved, real)} outside the folders a tool reads from: the project folder, its worktrees, your chat folder and the temp folder`,
                    roots.map((root) => `folder\t${root}`)
                );
            }

            return openedOn(real, info.size, handle);
        } catch (e) {
            await handle.close();

            throw e;
        }
    }
    /*
     * A file of the project inside its environment, judged on where it really lies there. The guest keeps every read to
     * the project's roots as well, so a link swapped in after the check still reads nothing outside them.
     */
    private async openThere(inside: InsideFiles, path: string): Promise<OpenedFile> {
        const { fs } = inside;
        const resolved = fs.path.resolve(inside.folder, path);
        const notFile = () => new ToolRefusal('bad-path', `${resolved} is no file; a path is resolved against the project folder unless it is absolute`);
        const real = await fs.realpath(resolved).catch(() => null);
        const info = real === null ? null : await fs.stat(real).catch(() => null);

        if (real === null || info === null || info.kind !== 'file') {
            throw notFile();
        }

        const within = (root: string): boolean => {
            const rest = fs.path.relative(root, real);
            return rest !== '..' && !rest.startsWith(`..${fs.path.sep}`) && !fs.path.isAbsolute(rest);
        };

        if (!inside.roots.some(within)) {
            throw new ToolRefusal(
                'path-outside',
                `${await outsidePath(resolved, real, fs)} outside the folders a tool reads from: the project folder, its worktrees and your chat folder`,
                inside.roots.map((root) => `folder\t${root}`)
            );
        }

        return { path: real, size: info.size, read: (into, position = 0) => readInside(fs, real, into, position), close: async () => undefined };
    }
}
