import { readFile } from 'node:fs/promises';
import type { WatchSeams } from '@adecore/agents';
import { fileExists } from '@adecore/utils/fs';
import { LANGUAGE_ERROR_CODES } from '@ruimte/contracts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { isDirectory } from '../disk/is-directory.ts';
import { refuseStartInside, startRefusal } from '../disk/machine-start.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { realOfNearest } from '../disk/real-path.ts';
import { errorText } from '../error-text.ts';
import type { StatPath } from './file-watch.ts';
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
}

/* The files of a project as its language servers need them, wherever the servers run. Every path is as this machine writes it. */
export interface ProjectFiles {
    /* Why the servers cannot run now; null while they can. */
    notReady(): string | null;
    /* The text of a file, or null when it cannot be read. */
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

    shows(_path: string): boolean {
        return true;
    }

    async agentWorktrees(folder: string): Promise<AgentWorktrees | null> {
        return (await this.options.agentWorktrees?.(folder)) ?? null;
    }

    watching(): FileWatching {
        return this.options.watch ?? {};
    }
}

/*
 * The files of a project that is linked to an environment. Its folder is this machine's, so its files are read, watched and
 * judged here; its servers and its git run inside, so nothing about them is asked of the machine.
 */
export class LinkedFiles extends MachineFiles {
    private readonly inside: LanguageInside;
    private readonly projectId: string;
    private readonly home: InsideHome;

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
}
