import { readFile } from 'node:fs/promises';
import machinePaths, { posix } from 'node:path';
import { SYSTEM_WATCH, type WatchSeams } from '@adecore/agents';
import { fileExists } from '@adecore/utils/fs';
import { isWithin } from '@adecore/utils/path';
import { LANGUAGE_ERROR_CODES } from '@ruimte/contracts';
import { orUnseen } from '../disk/fs-error.ts';
import { directoryWatcherOf } from '../disk/fs-watcher.ts';
import { isDirectory } from '../disk/is-directory.ts';
import { refuseStartInside, startRefusal } from '../disk/machine-start.ts';
import { isInside, type PathFlavor } from '../disk/paths.ts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';
import { realOfNearest } from '../disk/real-path.ts';
import { errorText } from '../error-text.ts';
import { forgetInsideListings, listInsideFiles } from '../fs/inside-search.ts';
import type { ProjectFileWatcher, StatPath } from './file-watch.ts';
import type { InsideHome, LanguageInside } from './inside.ts';
import { LanguageError } from './language-error.ts';
import { readDirectory, type ReadDirectory } from './manifests.ts';

/* The main checkout of a repository and the worktrees made for the nodes of agents there. */
export interface AgentWorktrees {
    main: string;
    paths: string[];
}

/* What a project's files are watched through. */
export type FileWatching = Pick<ConstructorParameters<typeof ProjectFileWatcher>[0], 'platform' | 'seams' | 'stat' | 'recursive' | 'join' | 'everyFile'>;

/* The files of a project as its language servers need them, wherever they are: the machine's disk, or an instance's. */
export interface ProjectFiles {
    readonly paths: PathFlavor;
    /* Why the files cannot be reached now; null while they can. */
    notReady(): string | null;
    /* The text of a file, or null when it cannot be read. */
    read(path: string): Promise<string | null>;
    exists(path: string): Promise<boolean>;
    isFolder(path: string): Promise<boolean>;
    list: ReadDirectory;
    /* The path past every link, up to the nearest folder that is there. */
    real(path: string): Promise<string>;
    /* Whether a real path is `root` or lies in it. */
    within(root: string, path: string): boolean;
    /* The line a file request stops at. */
    refuse(path: string): Promise<void>;
    /* Whether a path lies in a folder made from another machine's work. */
    untrusted(path: string): boolean | Promise<boolean>;
    /* The folder `program` starts in for one of the project; a rejection with the reason where it may not start. */
    startFolder(folder: string, program: string): Promise<string>;
    /* Why `program` may not start in a folder of the project, or go on in it; null when it may. */
    startRefusal(folder: string, program: string): Promise<string | null>;
    /* A path of the project as its servers name it; throws for one their environment does not show. */
    toProgram(path: string): string;
    /* The worktrees of agents of the repository a folder is in; null outside one, and a rejection when they cannot be read. */
    agentWorktrees(folder: string): Promise<AgentWorktrees | null>;
    /* Null while nothing can be watched there, which leaves the servers on what they read themselves. */
    watching(): FileWatching | null;
}

export interface MachineFilesOptions {
    /* The line a client's file requests stop at; a file under the machine's own state is refused. */
    machineHome: { refuse(path: string): Promise<void> };
    exists?: (path: string) => Promise<boolean>;
    isFolder?: (path: string) => Promise<boolean>;
    readText?: (path: string) => Promise<string | null>;
    /* The machine's own path flavor, the platform's by default. */
    machinePath?: PathFlavor;
    /* What the project's file watching reaches the platform and the clock through; the system's by default. */
    watch?: { platform?: NodeJS.Platform; seams?: WatchSeams; stat?: StatPath };
    /* Whether a path on the machine lies in a folder made from another machine's work, where no server runs the code it holds; none by default. */
    untrusted?: (path: string) => boolean;
    /* The main checkout of the repository a folder is in and the worktrees the daemon made for the nodes of agents there; null outside a repository. None by default. */
    agentWorktrees?: (folder: string) => Promise<AgentWorktrees | null>;
}

/* The files of a project whose servers run inside an environment, wherever the files are. */
export interface InsideProjectFiles extends ProjectFiles {
    /* The file system its programs run on, refused as unavailable while its environment is not ready. */
    fs(): ProjectFs;
}

/* The files of every project whose servers run on the machine. */
export class MachineFiles implements ProjectFiles {
    readonly paths: PathFlavor;
    readonly list = readDirectory;
    private readonly options: MachineFilesOptions;

    constructor(options: MachineFilesOptions) {
        this.options = options;
        this.paths = options.machinePath ?? machinePaths;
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

    within(root: string, path: string): boolean {
        return isWithin(root, path);
    }

    refuse(path: string): Promise<void> {
        return this.options.machineHome.refuse(path);
    }

    untrusted(path: string): boolean {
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

    async agentWorktrees(folder: string): Promise<AgentWorktrees | null> {
        return (await this.options.agentWorktrees?.(folder)) ?? null;
    }

    watching(): FileWatching {
        const { platform, seams, stat } = this.options.watch ?? {};

        return { platform, seams, stat };
    }
}

/* The most of a file inside an environment the servers' host reads as text, such as a `package.json` or a file an edit plans against. */
const INSIDE_TEXT_MAX = 16 * 1024 * 1024;

/* What the environment of a project answers for its servers, the same for one that lives inside and for a linked folder. */
class InsideWork {
    private readonly inside: LanguageInside;
    private readonly projectId: string;
    private readonly home: InsideHome;

    constructor(inside: LanguageInside, projectId: string, home: InsideHome) {
        this.inside = inside;
        this.projectId = projectId;
        this.home = home;
    }

    fs(): ProjectFs {
        try {
            return this.inside.fsOf(this.projectId);
        } catch (error) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, errorText(error));
        }
    }

    notReady(): string | null {
        try {
            this.fs();

            return null;
        } catch (error) {
            return errorText(error);
        }
    }

    /* Keyed by the place too, so a choice for a folder whose servers run on the machine never holds for the same path inside, nor the other way. */
    async agentWorktrees(folder: string): Promise<AgentWorktrees | null> {
        this.fs();
        const found = await this.inside.agentWorktrees(this.projectId, folder);

        return found === null ? null : { main: `${this.home.key}:${found.main}`, paths: found.paths };
    }
}

/*
 * The files of a folder of this machine that is linked to an environment. They are read, watched and judged here, where they
 * are, and every path is this machine's; its servers and its git run inside, so nothing about them is asked of the machine.
 */
export class LinkedFiles extends MachineFiles implements InsideProjectFiles {
    private readonly work: InsideWork;

    constructor(inside: LanguageInside, projectId: string, home: InsideHome, options: MachineFilesOptions) {
        super(options);
        this.work = new InsideWork(inside, projectId, home);
    }

    fs(): ProjectFs {
        return this.work.fs();
    }

    override notReady(): string | null {
        return this.work.notReady();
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

    override agentWorktrees(folder: string): Promise<AgentWorktrees | null> {
        return this.work.agentWorktrees(folder);
    }
}

/* The files of a project that lives inside an environment, through its `ProjectFs`; while its instance is not ready none of this reads the machine instead. */
export class InsideFiles implements InsideProjectFiles {
    readonly paths = posix;
    private readonly inside: LanguageInside;
    private readonly projectId: string;
    private readonly work: InsideWork;
    private readonly options: Pick<MachineFilesOptions, 'watch'>;

    constructor(inside: LanguageInside, projectId: string, home: InsideHome, options: Pick<MachineFilesOptions, 'watch'>) {
        this.inside = inside;
        this.projectId = projectId;
        this.work = new InsideWork(inside, projectId, home);
        this.options = options;
    }

    fs(): ProjectFs {
        return this.work.fs();
    }

    notReady(): string | null {
        return this.work.notReady();
    }

    async read(path: string): Promise<string | null> {
        try {
            return new TextDecoder().decode(await readAll(this.fs(), path, INSIDE_TEXT_MAX));
        } catch {
            return null;
        }
    }

    async exists(path: string): Promise<boolean> {
        return (await this.kindOf(path)) !== null;
    }

    async isFolder(path: string): Promise<boolean> {
        return (await this.kindOf(path)) === 'directory';
    }

    list: ReadDirectory = async (folder) => (await this.fs().names(folder)).map(({ name, kind }) => ({ name, directory: kind === 'directory' }));

    async real(path: string): Promise<string> {
        const real = await orUnseen(this.fs().realpath(path));
        const parent = posix.dirname(path);

        return real ?? (parent === path ? path : posix.join(await this.real(parent), posix.basename(path)));
    }

    within(root: string, path: string): boolean {
        return isInside(posix, root, path);
    }

    async refuse(): Promise<void> {
        // A path inside never reaches the machine's own state, and its file system keeps it to the project.
    }

    untrusted(path: string): Promise<boolean> {
        return this.inside.untrusted(this.projectId, path);
    }

    // A server that runs inside is where its folder belongs, so whether something may start on the machine is not asked.
    async startFolder(folder: string): Promise<string> {
        return folder;
    }

    async startRefusal(): Promise<null> {
        return null;
    }

    toProgram(path: string): string {
        return path;
    }

    agentWorktrees(folder: string): Promise<AgentWorktrees | null> {
        return this.work.agentWorktrees(folder);
    }

    /* One watch on the whole tree, through the project's file system. */
    watching(): FileWatching | null {
        if (this.notReady() !== null) {
            return null;
        }

        const fs = this.fs();

        return {
            recursive: true,
            join: posix.join,
            seams: {
                schedule: (this.options.watch?.seams ?? SYSTEM_WATCH).schedule,
                watch: (directory, options, listener) =>
                    directoryWatcherOf(fs, directory, options, (burst) => {
                        if (burst.kind === 'overflow') {
                            listener('change', null);

                            return;
                        }
                        for (const { path, kind } of burst.changes) {
                            listener(kind === 'changed' ? 'change' : 'rename', posix.relative(directory, path));
                        }
                    })
            },
            stat: (path) => kindIn(fs, path),
            everyFile: async (folder) => {
                forgetInsideListings(fs.place);

                return (await listInsideFiles(fs, folder)).files.map((file) => posix.join(folder, file));
            }
        };
    }

    private async kindOf(path: string): Promise<'file' | 'directory' | null> {
        try {
            return await kindIn(this.fs(), path);
        } catch {
            return null;
        }
    }
}

/* What stands at a path, or null for nothing; a file system that cannot say so rejects. */
async function kindIn(fs: ProjectFs, path: string): Promise<'file' | 'directory' | null> {
    const stat = await orUnseen(fs.stat(path));

    return stat === null ? null : stat.kind === 'directory' ? 'directory' : 'file';
}
