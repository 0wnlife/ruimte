import { constants, open, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { ToolRefusal } from '@adecore/agents/context';
import { isWithin } from '@adecore/utils/path';
import { checkInsideOnlyFile, outsidePath } from '../agent-calls/project-paths.ts';
import { tempFolders } from '../disk/agent-folders.ts';
import { AGENT_FILE_PREFIX, copyOut, type CopyOutRules } from '../disk/copy-out.ts';
import { isOnMachine, readInsideOnly } from '../disk/inside-path.ts';
import { READ_CHUNK, type ProjectFs } from '../disk/project-fs.ts';
import { realOrNull } from '../disk/real-path.ts';
import { namedInside, runsInside } from '../fs/inside-lookup.ts';
import type { ImageFiles } from './visual-images.ts';

// How a refusal says that a path is outside the folders: of the machine, and of an environment.
const OUTSIDE_CODES: ReadonlySet<string> = new Set(['path-outside', 'path-outside-project']);

const COPY_RULES: CopyOutRules = {
    maxBytes: 512 * 1024 * 1024,
    maxEntries: 1,
    links: 'refuse',
    refuse: (message) => new ToolRefusal('not-copied', message),
    prefix: AGENT_FILE_PREFIX
};

/* A file the caller may hand a tool, open, which its user reads from and closes. */
export interface OpenedFile {
    /* The real path of what the handle has open. */
    path: string;
    size: number;
    handle: FileHandle;
}

/* Where a judged file is read: from its handle on this machine, or through the file system of the environment that has it. */
type FoundFile = { kind: 'machine'; file: OpenedFile } | { kind: 'inside'; real: string; size: number; fs: ProjectFs };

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

/* The same for a file inside, which crosses in pieces. */
async function readFound(found: FoundFile, into: Buffer): Promise<number> {
    if (found.kind === 'machine') {
        return await readOpened(found.file.handle, into);
    }

    let length = 0;

    while (length < into.length) {
        const wanted = Math.min(READ_CHUNK, into.length - length);
        // Never more than was asked for, whatever the guest answers.
        const piece = (await found.fs.read(found.real, { offset: length, length: wanted })).subarray(0, wanted);

        if (piece.byteLength === 0) {
            break;
        }

        into.set(piece, length);
        length += piece.byteLength;
    }

    return length;
}

function sizeOf(found: FoundFile): number {
    return found.kind === 'machine' ? found.file.size : found.size;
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
 * back may also come from the folders the machine keeps its shots in. An agent inside an environment has a
 * temp folder of its own there, so the machine's is none of the folders, however the path it names or a link leads there.
 */
export class AgentFiles {
    private readonly folder: string;
    private readonly roots: readonly string[];
    private readonly temp: readonly string[];
    private readonly shotRoots: readonly string[];

    constructor(folder: string, roots: readonly string[], { temp = [], shots = [] }: { temp?: readonly string[]; shots?: readonly string[] } = {}) {
        this.folder = folder;
        this.roots = roots;
        this.temp = temp;
        this.shotRoots = shots;
    }

    static async of(folder: string, worktrees: readonly string[], callerFolders: readonly string[], shotFolders: readonly string[] = []): Promise<AgentFiles> {
        const real = async (paths: readonly string[]) => [
            ...new Set((await Promise.all(paths.map(realOrNull))).filter((root): root is string => root !== null))
        ];

        return new AgentFiles(folder, await real([folder, ...worktrees, ...callerFolders]), {
            temp: await real(tempFolders()),
            shots: await real(shotFolders)
        });
    }

    /*
     * A regular file the caller may hand a tool, resolved against the project folder unless absolute; the caller closes its
     * handle. One that only an environment has comes through a copy, since whoever asks for a handle reads it on this
     * machine. The copy goes once it is open, which leaves the handle as it was; a system that keeps an open file leaves it
     * among the temporary ones, where the copies out of environments are swept (`InsideCopies`).
     */
    async open(path: string): Promise<OpenedFile> {
        const found = await this.find(path, this.roots);

        if (found.kind === 'machine') {
            return found.file;
        }

        const copy = await copyOut(found.fs, found.real, tmpdir(), COPY_RULES);

        try {
            const handle = await open(copy.path, constants.O_RDONLY);

            return { path: copy.path, size: (await handle.stat()).size, handle };
        } finally {
            await copy.remove();
        }
    }

    /* At most `into.length` bytes of a file the caller may hand a tool, and how many there were. */
    async read(path: string, into: Buffer): Promise<number> {
        return await this.reading(path, this.roots, (found) => readFound(found, into));
    }

    /* The bytes of a png a tool handed back, or null when it is gone, too large or outside the folders a picture may come from. */
    async picture(path: string, maxBytes: number): Promise<Buffer | null> {
        try {
            return await this.reading(path, [...this.roots, ...this.shotRoots], async (found) => {
                if (sizeOf(found) > maxBytes) {
                    return null;
                }

                const bytes = Buffer.alloc(sizeOf(found));

                return bytes.subarray(0, await readFound(found, bytes));
            });
        } catch (e) {
            if (e instanceof ToolRefusal) {
                return null;
            }

            throw e;
        }
    }

    /* What a page's local images are read through: only inside the same folders, a path outside them read as one this process may not read. */
    images(): ImageFiles {
        const inside = async <T>(path: string, take: () => Promise<T>): Promise<T> => {
            try {
                return await take();
            } catch (e) {
                if (e instanceof ToolRefusal && OUTSIDE_CODES.has(e.code)) {
                    throw Object.assign(new Error(e.message), { code: 'EACCES' });
                }

                // An environment that cannot be asked says so itself; the file may well be there.
                if (e instanceof ToolRefusal && e.code === 'bad-path') {
                    throw Object.assign(new Error(`${path} is no file`), { code: 'ENOENT' });
                }

                throw e;
            }
        };

        return {
            size: (path) => inside(path, () => this.reading(path, this.roots, async (found) => sizeOf(found))),
            read: (path, into) => inside(path, () => this.read(path, into))
        };
    }

    /* Hands over the file at a path, and closes what was opened for it. */
    private async reading<T>(path: string, roots: readonly string[], take: (found: FoundFile) => Promise<T>): Promise<T> {
        const found = await this.find(path, roots);

        try {
            return await take(found);
        } finally {
            if (found.kind === 'machine') {
                await found.file.handle.close();
            }
        }
    }

    private async find(path: string, roots: readonly string[]): Promise<FoundFile> {
        const resolved = resolve(this.folder, path);

        if (readInsideOnly(resolved) !== null) {
            return await this.findInside(resolved, roots);
        }

        const named = namedInside(this.folder, path);

        if (named.kind === 'here') {
            return { kind: 'machine', file: await openOnMachine(resolved, runsInside(this.folder) ? roots : [...roots, ...this.temp]) };
        }

        try {
            return { kind: 'machine', file: await openOnMachine(resolved, roots) };
        } catch (e) {
            if (named.kind === 'not-ready') {
                throw new ToolRefusal('environment-not-ready', named.reason);
            }
            if (named.path === null) {
                throw e;
            }

            return await this.findNamed(named.path, roots).catch((inside: unknown) => {
                // The answer to the path as given is the one an agent can act on, but not where the environment gave no answer.
                throw inside instanceof ToolRefusal && (inside.code === 'bad-path' || OUTSIDE_CODES.has(inside.code)) ? e : inside;
            });
        }
    }

    /* A path an agent named inside, by how it goes here: in a folder of the machine that its environment shows, or only there. */
    private async findNamed(named: string, roots: readonly string[]): Promise<FoundFile> {
        return readInsideOnly(named) === null ? { kind: 'machine', file: await openOnMachine(named, roots) } : await this.findInside(named, roots);
    }

    /* A link inside may lead to a file of the machine, which is then read here like any other. */
    private async findInside(path: string, roots: readonly string[]): Promise<FoundFile> {
        const found = await checkInsideOnlyFile(this.folder, path);

        return isOnMachine(found.fs, found.real) ? { kind: 'machine', file: await openOnMachine(found.real, roots) } : { kind: 'inside', ...found };
    }
}

async function openOnMachine(resolved: string, roots: readonly string[]): Promise<OpenedFile> {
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

        return { path: real, size: info.size, handle };
    } catch (e) {
        await handle.close();

        throw e;
    }
}
