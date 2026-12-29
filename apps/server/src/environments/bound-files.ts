import { basename, dirname } from 'node:path';
import { gitFolderOf } from '../disk/machine-start.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { PortReach } from '../disk/port-reach.ts';
import type { FsLookup, ProjectFs } from '../disk/project-fs.ts';
import { errorText } from '../error-text.ts';
import { insidePath, type Mount } from './boot.ts';
import type { StartGuestFsOptions } from './guest-client.ts';
import type { InsideRunner } from './inside-runner.ts';
import { MountedFs } from './mounted-fs.ts';
import type { Placement } from './placement.ts';
import type { Prepared } from './preparer.ts';
import type { EnvironmentTarget } from './provider.ts';
import { WORKTREE_PROBE_SCRIPT, type InsideWorktreeRoots } from './worktree-roots.ts';

/* The file guest inside an environment (`GuestFs`). */
export interface FileGuest extends ProjectFs, PortReach {
    /* Settles with the reason once it ended. */
    readonly ended: Promise<string>;
    end(): void;
    /* Widens the folders it may touch. */
    allow(roots: readonly string[]): Promise<void>;
}

export type StartFileGuest = (options: StartGuestFsOptions) => Promise<FileGuest>;

/* Where the worktrees of a repository of the project go inside, both as the machine writes them (`MountedFs`). */
export interface WorktreeRoot {
    repository: string;
    root: string;
}

interface OpenFiles {
    fs: MountedFs;
    guest: FileGuest;
    worktreeRoots: readonly WorktreeRoot[];
}

type Reached = { kind: 'opening' } | ({ kind: 'open' } & OpenFiles) | { kind: 'closed'; reason: string };

/*
 * The way git and the searches of a bound project get inside: the file guest over its folders. It opens beside everything
 * else and never holds that up: while it opens, or once it ended, a terminal still runs inside and only this says why it
 * cannot.
 */
export class BoundFiles {
    private readonly title: string;
    private readonly changed: () => void;
    private readonly settled: Promise<void>;
    private reached: Reached = { kind: 'opening' };

    /* `changed` hears that it opened, or ended by itself. */
    constructor(title: string, open: Promise<OpenFiles>, changed: () => void) {
        this.title = title;
        this.changed = changed;
        this.settled = open.then(
            (files) => this.opened(files),
            (e: unknown) => this.close(errorText(e))
        );
    }

    /* Its files now, or why there are none. */
    lookup(): FsLookup {
        const { reached } = this;

        switch (reached.kind) {
            case 'open':
                return { kind: 'ready', fs: reached.fs };
            case 'opening':
                return { kind: 'not-ready', reason: `The files inside ${this.title} are being opened. Try again in a moment.` };
            case 'closed':
                return { kind: 'not-ready', reason: `The files inside ${this.title} cannot be reached: ${reached.reason}` };
        }
    }

    /* The same, once it opened or could not. */
    async whenSettled(): Promise<FsLookup> {
        await this.settled;

        return this.lookup();
    }

    /* Where worktrees go inside, none until it is open. */
    get worktreeRoots(): readonly WorktreeRoot[] {
        return this.reached.kind === 'open' ? this.reached.worktreeRoots : [];
    }

    /* What asks for a server from inside; null while it is not open. */
    get reach(): PortReach | null {
        return this.reached.kind === 'open' ? this.reached.guest : null;
    }

    /* Whether it ended or never opened, so only another one reaches inside. */
    get isClosed(): boolean {
        return this.reached.kind === 'closed';
    }

    /* Ends it from the machine's side, which is no news. */
    end(): void {
        const { reached } = this;

        this.reached = { kind: 'closed', reason: 'it was ended' };
        if (reached.kind === 'open') {
            reached.guest.end();
        }
    }

    private opened(files: OpenFiles): void {
        const { guest } = files;

        // Ended while it opened: nobody will ask it anything.
        if (this.isClosed) {
            guest.end();

            return;
        }
        this.reached = { kind: 'open', ...files };
        void guest.ended.then((reason) => this.close(reason));
        this.changed();
    }

    private close(reason: string): void {
        if (this.isClosed) {
            return;
        }
        this.reached = { kind: 'closed', reason };
        this.changed();
    }
}

/*
 * Starts the file guest of a bound project, held to the folders its environment shows and those its worktrees go in there,
 * and never let into the accounts' sign-in.
 */
export class BoundGuests {
    private readonly runner: InsideRunner;
    private readonly start: StartFileGuest;
    private readonly roots: InsideWorktreeRoots;
    // Every guest is a life of its own, so nothing remembered about the files of one is read for the next.
    private lives = 0;

    constructor(runner: InsideRunner, start: StartFileGuest, roots: InsideWorktreeRoots) {
        this.runner = runner;
        this.start = start;
        this.roots = roots;
    }

    open(key: PlaceKey, { placement, home }: Pick<Prepared, 'placement' | 'home'>, target: EnvironmentTarget, changed: () => void): BoundFiles {
        this.lives += 1;

        return new BoundFiles(placement.title, this.reach(key, this.lives, placement, home, target), changed);
    }

    private async reach(key: PlaceKey, life: number, placement: Placement, home: string, { folder, shares }: EnvironmentTarget): Promise<OpenFiles> {
        const { pipe, joinsArguments, mounts, title } = placement;
        const signIn = new Set(shares.map((share) => share.inside));
        const repositories = await insideRepositories(folder, mounts);
        const place = { project: key, environment: placement.environment };

        // As the user processes run as inside, since the guest is held to roots already decided.
        await this.roots.decide(place, repositories, home, (args) => this.runner.run(placement, ['sh', '-c', WORKTREE_PROBE_SCRIPT, 'ruimte', ...args]));

        const guest = await this.start({
            place: { kind: 'environment', id: key, life },
            prefix: pipe,
            joinsArguments,
            roots: [
                ...new Set([
                    ...mounts.map((mount) => mount.inside).filter((inside) => !signIn.has(inside)),
                    ...repositories.map((repository) => this.roots.rootOf(place, repository))
                ])
            ],
            spawn: this.runner.spawn,
            env: this.runner.env,
            cwd: folder
        });
        const fs = new MountedFs(guest, { id: key, life, mounts, title });

        return {
            fs,
            guest,
            worktreeRoots: repositories.map((repository) => ({
                repository: fs.fromProgram(repository),
                root: fs.fromProgram(this.roots.rootOf(place, repository))
            }))
        };
    }
}

/* The project's folder inside, and the top of the repository it is a part of, where git keeps the worktrees of all of it. */
async function insideRepositories(folder: string, mounts: readonly Mount[]): Promise<string[]> {
    const git = await gitFolderOf(folder);
    const tops = git !== null && basename(git) === '.git' ? [folder, dirname(git)] : [folder];

    return [...new Set(tops.map((top) => insidePath(top, mounts)).filter((inside) => inside !== null))];
}
