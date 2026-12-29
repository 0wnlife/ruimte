import { readFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { SYSTEM_WATCH, type WatchSeams } from '@adecore/agents';
import { fileExists } from '@adecore/utils/fs';
import { LANGUAGE_ERROR_CODES } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { isUnanswered, orAbsent, orUnseen, ProjectFsError } from '../disk/fs-error.ts';
import { directoryWatcherOf } from '../disk/fs-watcher.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { isDirectory } from '../disk/is-directory.ts';
import { refuseStartInside, startRefusal } from '../disk/machine-start.ts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';
import { realOfNearest } from '../disk/real-path.ts';
import { errorText } from '../error-text.ts';
import { statPath, type StatPath } from './file-watch.ts';
import type { InsideHome, LanguageInside } from './inside.ts';
import { LanguageError } from './language-error.ts';

/* The main checkout of a repository and the worktrees made for the nodes of agents there. */
export interface AgentWorktrees {
    main: string;
    paths: string[];
}

/* What a project's files are watched through; the system's own by default. */
export interface FileWatching {
    platform?: NodeJS.Platform;
    seams?: WatchSeams;
    stat?: StatPath;
    /* Whether a directory lies apart from every tree the platform watches in one call, so it takes a watch of its own. */
    apart?(directory: string): boolean;
}

/* The files of a project as its language servers need them, wherever the servers run. Every path is as this machine writes it. */
export interface ProjectFiles {
    /* Why the servers cannot run now; null while they can. */
    notReady(): string | null;
    /* The text of a file, or null when it cannot be read; a rejection when the files cannot be asked at all. */
    read(path: string): Promise<string | null>;
    exists(path: string): Promise<boolean>;
    isFolder(path: string): Promise<boolean>;
    /* The path past every link, up to the nearest folder that is there. */
    real(path: string): Promise<string>;
    /* Whether a path lies in a folder made from another machine's work. */
    untrusted(path: string): Promise<boolean>;
    /* The folder `program` starts in for one of the project; a rejection with the reason where it may not start. */
    startFolder(folder: string, program: string): Promise<string>;
    /* Why `program` may not start in a folder of the project, or go on in it; null when it may. */
    startRefusal(folder: string, program: string): Promise<string | null>;
    /* A path as the project's servers name it; throws for one their environment does not show. */
    toProgram(path: string): string;
    /* The one way a path goes by here, which it may be named otherwise than. */
    named(path: string): string;
    /* Whether the servers can see a file. */
    shows(path: string): boolean;
    /* The worktrees of agents of the repository a folder is in; null outside one, and a rejection when they cannot be read. */
    agentWorktrees(folder: string): Promise<AgentWorktrees | null>;
    watching(): FileWatching;
}

export interface MachineFilesOptions {
    exists?: (path: string) => Promise<boolean>;
    isFolder?: (path: string) => Promise<boolean>;
    readText?: (path: string) => Promise<string | null>;
    /* What the project's file watching reaches the platform and the clock through; the system's by default. */
    watch?: FileWatching;
    /* Whether a path lies in a folder made from another machine's work, where no server runs the code it holds; none by default. */
    untrusted?: (path: string) => boolean;
    /* The main checkout of the repository a folder is in and the worktrees the daemon made for the nodes of agents there; null outside a repository. None by default. */
    agentWorktrees?: (folder: string) => Promise<AgentWorktrees | null>;
}

/* The files of every project whose servers run on this machine. */
export class MachineFiles implements ProjectFiles {
    protected readonly options: MachineFilesOptions;

    constructor(options: MachineFilesOptions) {
        this.options = options;
    }

    notReady(): string | null {
        return null;
    }

    read(path: string): Promise<string | null> {
        return this.options.readText === undefined ? readFile(path, 'utf8').catch(() => null) : this.options.readText(path);
    }

    exists(path: string): Promise<boolean> {
        return (this.options.exists ?? fileExists)(path);
    }

    isFolder(path: string): Promise<boolean> {
        return (this.options.isFolder ?? isDirectory)(path);
    }

    real(path: string): Promise<string> {
        return realOfNearest(path);
    }

    async untrusted(path: string): Promise<boolean> {
        return this.options.untrusted?.(path) === true;
    }

    startFolder(folder: string, program: string): Promise<string> {
        return refuseStartInside(folder, program);
    }

    startRefusal(folder: string, program: string): Promise<string | null> {
        return startRefusal(folder, program);
    }

    toProgram(path: string): string {
        return path;
    }

    named(path: string): string {
        return path;
    }

    // A path that exists only inside an environment is no file of a project that runs here.
    shows(path: string): boolean {
        return readInsideOnly(path) === null;
    }

    async agentWorktrees(folder: string): Promise<AgentWorktrees | null> {
        return (await this.options.agentWorktrees?.(folder)) ?? null;
    }

    watching(): FileWatching {
        return this.options.watch ?? {};
    }
}

/* The most of a file of a project inside that is read as text, such as one an edit plans against. */
const INSIDE_TEXT_MAX = 16 * 1024 * 1024;

/*
 * The files of a project that is linked to an environment. Its folder is this machine's, so it is watched and judged here;
 * its servers and its git run inside, so nothing about them is asked of the machine. What a file says is read inside all the
 * same, since a process there can put a link, a pipe or a device under any name in that folder, also between a look and the
 * read. A worktree may exist only inside: each path says so itself (`readInsideOnly`), and goes through the project's file
 * system there. While that is not ready, such a path cannot be asked about, which is never the same as nothing being there.
 */
export class LinkedFiles extends MachineFiles {
    private readonly inside: LanguageInside;
    private readonly projectId: string;
    private readonly home: InsideHome;
    /* The names each watched folder inside had when it was last asked, which tells what went while nobody could hear of it. */
    private readonly seen = new Map<string, Set<string>>();

    constructor(inside: LanguageInside, projectId: string, home: InsideHome, options: MachineFilesOptions) {
        super(options);
        this.inside = inside;
        this.projectId = projectId;
        this.home = home;
    }

    /* The file system the project's programs run on, refused as unavailable while its environment is not ready. */
    fs(): ProjectFs {
        try {
            return this.inside.fsOf(this.projectId);
        } catch (error) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, errorText(error));
        }
    }

    override notReady(): string | null {
        try {
            this.fs();

            return null;
        } catch (error) {
            return errorText(error);
        }
    }

    override async read(path: string): Promise<string | null> {
        try {
            return new TextDecoder().decode(await readAll(this.fs(), path, INSIDE_TEXT_MAX));
        } catch (error) {
            if (isUnanswered(error)) {
                throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, errorText(error));
            }
            if (error instanceof ProjectFsError) {
                return null;
            }

            throw error;
        }
    }

    override async exists(path: string): Promise<boolean> {
        return readInsideOnly(path) === null ? await super.exists(path) : (await kindIn(this.fs(), path)) !== null;
    }

    override async isFolder(path: string): Promise<boolean> {
        return readInsideOnly(path) === null ? await super.isFolder(path) : (await kindIn(this.fs(), path)) === 'directory';
    }

    override async real(path: string): Promise<string> {
        if (readInsideOnly(path) === null) {
            return await super.real(path);
        }

        const real = await orUnseen(this.fs().realpath(path));

        return real ?? join(await this.real(dirname(path)), basename(path));
    }

    /*
     * A path inside is judged as it is written and by where its links lead there. One that cannot be judged counts as another
     * machine's work, since the link that would tell may be what hides it.
     */
    override async untrusted(path: string): Promise<boolean> {
        const asWritten = await super.untrusted(path);

        if (asWritten || readInsideOnly(path) === null) {
            return asWritten;
        }
        if (this.notReady() !== null) {
            // Nothing starts now, and every open document is judged again once it is ready.
            return false;
        }

        try {
            return await super.untrusted(await this.real(path));
        } catch {
            return true;
        }
    }

    // The start happens inside, so whether one may happen in this folder on the machine is not asked.
    override async startFolder(folder: string): Promise<string> {
        return folder;
    }

    override async startRefusal(): Promise<null> {
        return null;
    }

    override toProgram(path: string): string {
        return this.fs().toProgram(path);
    }

    /* A folder of the machine that is shown inside goes by its name here. A path that cannot be asked about stays as it is. */
    override named(path: string): string {
        if (readInsideOnly(path) === null) {
            return path;
        }

        try {
            const fs = this.fs();

            return fs.fromProgram(fs.toProgram(path));
        } catch {
            return path;
        }
    }

    /* While the environment is not ready nothing says what it shows, and every document is judged again once it is. */
    override shows(path: string): boolean {
        try {
            this.toProgram(path);

            return true;
        } catch (error) {
            return !(error instanceof ProjectFsError && error.code === 'outside-root');
        }
    }

    /* Keyed by the project too, so a choice for a folder whose servers run on the machine never holds for them inside, nor the other way. */
    override async agentWorktrees(folder: string): Promise<AgentWorktrees | null> {
        this.fs();
        const found = await this.inside.agentWorktrees(this.projectId, folder);

        return found === null ? null : { main: `${this.home.key}:${found.main}`, paths: found.paths };
    }

    /* The machine watches its own folders; a folder that exists only inside is watched there. */
    override watching(): FileWatching {
        const here = super.watching();
        const seams = here.seams ?? SYSTEM_WATCH;
        const stat = here.stat ?? statPath;

        return {
            ...here,
            apart: (directory) => readInsideOnly(directory) !== null,
            stat: async (path) => (readInsideOnly(path) === null ? await stat(path) : await this.look(path)),
            seams: {
                schedule: seams.schedule,
                watch: (directory, options, listener) =>
                    readInsideOnly(directory) === null ? seams.watch(directory, options, listener) : this.watchInside(directory, listener)
            }
        };
    }

    /* What stands at a path of a watched folder inside, noted for the next time its names are compared. */
    private async look(path: string): Promise<'file' | 'directory' | null> {
        const kind = await kindIn(this.fs(), path);
        const names = this.seen.get(dirname(path));

        if (kind === null) {
            names?.delete(basename(path));
        } else {
            names?.add(basename(path));
        }

        return kind;
    }

    /*
     * One directory inside, watched in the shape the machine's watch has. Where nobody saw what changed, in a burst too large
     * to name its files or before a watch that ended was opened again, every name it has or had counts as one that changed.
     */
    private watchInside(directory: string, listener: Parameters<WatchSeams['watch']>[2]): ReturnType<WatchSeams['watch']> {
        const fs = this.fs();
        let open = true;
        const compare = async (tell: boolean): Promise<void> => {
            // A listing that fails says nothing of what went, so the names stay for the next one.
            const names = new Set(((await orAbsent(fs.names(directory))) ?? []).map(({ name }) => name));

            if (!open) {
                return;
            }

            const before = this.seen.get(directory) ?? new Set();

            this.seen.set(directory, names);
            for (const name of tell ? new Set([...before, ...names]) : []) {
                listener(before.has(name) ? 'change' : 'rename', name);
            }
        };
        const watcher = directoryWatcherOf(fs, directory, { recursive: false }, (burst) => {
            if (burst.kind === 'overflow') {
                void bestEffort('name the files of a folder inside that changed all at once', compare(true));

                return;
            }
            for (const { path, kind } of burst.changes) {
                listener(kind === 'changed' ? 'change' : 'rename', relative(directory, path));
            }
        });
        const again = this.seen.has(directory);

        if (!again) {
            this.seen.set(directory, new Set());
        }
        void bestEffort('name the files of a folder inside that is watched', compare(again));

        return {
            on: (event, fail) => watcher.on(event, fail),
            close: () => {
                open = false;
                watcher.close();
            }
        };
    }
}

/* What stands at a path inside, or null for nothing; a file system that cannot say so rejects. */
async function kindIn(fs: ProjectFs, path: string): Promise<'file' | 'directory' | null> {
    const stat = await orUnseen(fs.stat(path));

    return stat === null ? null : stat.kind === 'directory' ? 'directory' : 'file';
}
