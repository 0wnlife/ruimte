import { isWithin } from '@adecore/utils/path';
import { MAX_ENVIRONMENT_PATH, MAX_WORKTREES_INSIDE } from '@ruimte/contracts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom, insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { entryInto, startPlaceOf } from '../disk/machine-start.ts';
import { projectKey, projectOfKey, type PlaceKey } from '../disk/place-key.ts';
import { MACHINE_REACH, type PortReach } from '../disk/port-reach.ts';
import { readyFs, type FsLookup, type ProjectFs } from '../disk/project-fs.ts';
import { realOfNearest, realOrSelf } from '../disk/real-path.ts';
import type { RememberedWorktrees } from './bindings.ts';
import type { BoundFiles, WorktreeRoot } from './bound-files.ts';

/* A bound project with the folders of this machine a process in its environment can write, all by their real paths. */
export interface WritingProject {
    projectId: string;
    // Its own folder, one of `folders`; null while the machine does not know it.
    own: string | null;
    folders: readonly string[];
}

/* A file or folder as the environment that can change it has it. */
export interface SharedPath {
    fs: ProjectFs;
    path: string;
}

/* A worktree that exists only inside, by the path it goes by here, and the title of its environment. */
export interface WorktreeElsewhere {
    path: string;
    title: string;
}

export interface WorkHost {
    /* Why nobody knows which projects are bound; null while that is known. */
    readonly unreadable: string | null;
    isBound(projectId: string): boolean;
    writing(): readonly WritingProject[];
    /* The way to the folders of a bound project inside, once its environment is ready. */
    files(projectId: string): BoundFiles | undefined;
    notReady(projectId: string): string;
    /*
     * Remembers which worktrees of a repository exist only inside, for whoever is about to rebuild or remove the environment,
     * and forgets those that are not among them any more and are gone there. `more` says that these are not all. Answers the new ones.
     */
    keepWorktrees(projectId: string, repository: string, worktrees: readonly string[], more: boolean): Promise<readonly string[]>;
    /* Which of these paths hold no checkout in the environment of a project, as far as it can tell. */
    goneInside(projectId: string, paths: readonly string[]): Promise<readonly string[]>;
    /* The worktrees a rebuild or removal took since the daemon started. */
    taken(): readonly RememberedWorktrees[];
    environmentOf(projectId: string): string | null;
    titleOf(environment: string): string;
    /* The worktrees that exist only inside, of every project in every environment, until they are gone. */
    remembered(): readonly RememberedWorktrees[];
    /* Settles once nothing about the environment of the project is being asked or prepared. */
    settled(projectId: string): Promise<unknown>;
}

const ON_MACHINE: FsLookup = { kind: 'ready', fs: hostFs };

/*
 * Where the work of a project runs, which is every command Ruimte runs for it: on the machine, or inside the environment it
 * is bound to. The one place that decides it; whatever cannot be told, or is not ready, comes with the reason and never as
 * the machine instead. The project's own folder is the machine's either way.
 */
export class WorkPlaces {
    private readonly host: WorkHost;
    private readonly listeners = new Set<(key: PlaceKey) => void>();

    constructor(host: WorkHost) {
        this.host = host;
    }

    /* Where a project's work runs, from what is known now. */
    now(projectId: string): FsLookup {
        if (this.host.unreadable !== null) {
            return { kind: 'not-ready', reason: this.host.unreadable };
        }
        if (!this.host.isBound(projectId)) {
            return ON_MACHINE;
        }

        return this.host.files(projectId)?.lookup() ?? { kind: 'not-ready', reason: this.host.notReady(projectId) };
    }

    /* Whether the work of a project runs on the machine itself; false as well while that cannot be told. */
    onMachine(projectId: string): boolean {
        const lookup = this.now(projectId);

        return lookup.kind === 'ready' && lookup.fs.place.kind === 'machine';
    }

    /* Where a project's work runs, for a caller that can wait for an environment that is just being made ready. It never starts one. */
    async of(projectId: string): Promise<FsLookup> {
        if (this.host.isBound(projectId)) {
            await this.host.settled(projectId);
            await this.host.files(projectId)?.whenSettled();
        }

        return this.now(projectId);
    }

    /* What asks whether a server of the project listens, from where it runs; null while nobody can ask there. */
    reachOf(projectId: string): PortReach | null {
        if (this.host.unreadable !== null) {
            return null;
        }

        return this.host.isBound(projectId) ? (this.host.files(projectId)?.reach ?? null) : MACHINE_REACH;
    }

    /*
     * Where work in a folder runs that names no project. Whether it may run here is `disk/machine-start.ts`'s to say; this adds
     * whose environment it then runs in. A folder that exists only inside names its project itself.
     */
    async at(path: string): Promise<FsLookup> {
        if (this.host.unreadable !== null) {
            return { kind: 'not-ready', reason: this.host.unreadable };
        }

        const only = readInsideOnly(path);

        if (only !== null) {
            const owner = this.ownerOf(path);

            return owner === null
                ? { kind: 'not-ready', reason: `${only.path} exists only inside an environment that no project of this machine runs in now.` }
                : await this.of(owner);
        }

        const place = await startPlaceOf(path);

        if (place.kind === 'here') {
            return ON_MACHINE;
        }

        const projectId = place.kind === 'inside' ? this.projectWriting(place.written, await realOfNearest(path)) : null;

        return projectId === null ? { kind: 'not-ready', reason: place.refusal } : await this.of(projectId);
    }

    /*
     * How to read what a path of this machine names when a process inside can put a link in its place at any moment: through the
     * project whose environment has it, where such a link leads to nothing else of this machine. Null when no process inside has
     * a say in where the path leads. Throws while that, or the environment, cannot be asked.
     */
    async sharedAt(path: string): Promise<SharedPath | null> {
        if (this.host.unreadable !== null) {
            throw new ProjectFsError('not-ready', this.host.unreadable);
        }

        const entry = await entryInto(
            this.host.writing().flatMap(({ folders }) => folders),
            path
        );
        const projectId = entry === null ? null : this.projectWriting(entry.folder, entry.path);

        if (entry === null || projectId === null) {
            return null;
        }

        return { fs: readyFs(await this.of(projectId)), path: entry.path };
    }

    /* Where the worktrees of a project go that exist only inside; none for one on the machine or whose environment is not ready. */
    worktreeRootsOf(key: PlaceKey): readonly WorktreeRoot[] {
        return this.filesOf(key)?.worktreeRoots ?? [];
    }

    /* Every folder that holds worktrees of a project and exists only inside: those roots, and each worktree a person made elsewhere there. */
    worktreeFoldersOf(projectId: string): readonly string[] {
        return this.host.files(projectId)?.worktreeFolders ?? [];
    }

    /* Takes in the worktrees git lists for a repository of a project: the files of those that exist only inside can be reached from here on. Answers those seen for the first time. */
    async listedWorktrees(key: PlaceKey, repository: string, worktrees: readonly string[]): Promise<readonly string[]> {
        const projectId = projectOfKey(key);

        if (projectId === null) {
            return [];
        }

        const inside = worktrees.filter((path) => readInsideOnly(path) !== null);
        // A program inside says what git lists, so how much of it is kept and opened is decided here.
        const kept = inside.filter((path) => path.length <= MAX_ENVIRONMENT_PATH).slice(0, MAX_WORKTREES_INSIDE);

        const [fresh] = await Promise.all([
            this.host.keepWorktrees(projectId, repository, kept, kept.length < inside.length),
            this.host.files(projectId)?.openWorktrees(kept)
        ]);

        return fresh;
    }

    /* Which of these paths hold no checkout in the environment of a project; one past the limit, or that cannot be told, is not among them. */
    async goneWorktrees(key: PlaceKey, paths: readonly string[]): Promise<readonly string[]> {
        const projectId = projectOfKey(key);
        const inside = paths.filter((path) => readInsideOnly(path) !== null).slice(0, MAX_WORKTREES_INSIDE);

        return projectId === null || inside.length === 0 ? [] : await this.host.goneInside(projectId, inside);
    }

    /* Whether a rebuild or removal took the worktree of a repository at a path inside, with none seen there in any environment since. */
    async wasTaken(repository: string, inside: string): Promise<boolean> {
        const taken = this.host.taken().filter(({ paths }) => paths.some((path) => readInsideOnly(path)?.path === inside));

        if (taken.length === 0 || (await this.worktreeElsewhere(repository, inside, null)) !== null) {
            return false;
        }

        const [real, ...others] = await Promise.all([repository, ...taken.map((each) => each.repository)].map(realOrSelf));

        return others.includes(real);
    }

    /*
     * The worktree of a repository that git wrote down by a path inside, when an environment other than that of the project
     * `here` still has it; null for the machine.
     */
    async worktreeElsewhere(repository: string, inside: string, here: PlaceKey | null): Promise<WorktreeElsewhere | null> {
        const own = here === null ? null : projectOfKey(here);
        const isHere = ({ projectId, environment }: RememberedWorktrees): boolean =>
            own !== null && environment === this.host.environmentOf(own) && this.inOneEnvironment(projectId, own);
        const elsewhere = this.host.remembered().filter((remembered) => !isHere(remembered));
        // Git names a repository by its real path, and an environment by the folder it was told to show.
        const real = elsewhere.length === 0 ? repository : await realOrSelf(repository);

        for (const { projectId, environment, repository: listed, paths, more } of elsewhere) {
            const path = paths.find((kept) => readInsideOnly(kept)?.path === inside);

            if ((path === undefined && !more) || (listed !== repository && (await realOrSelf(listed)) !== real)) {
                continue;
            }

            return { path: path ?? insideOnlyFrom(projectKey(projectId), inside.split('/').filter(Boolean)), title: this.host.titleOf(environment) };
        }

        return null;
    }

    /* Whether two paths that exist only inside are of one environment, where projects bound to the same one each have a name for a folder. */
    sharesEnvironment(left: string, right: string): boolean {
        const [one, other] = [this.ownerOf(left), this.ownerOf(right)];

        return one !== null && other !== null && this.inOneEnvironment(one, other);
    }

    /*
     * Whether two projects run in the very same environment now. A provider may run one for each project under a single id, so
     * the folders of both have to be shown at the same place in it as well.
     */
    private inOneEnvironment(one: string, other: string): boolean {
        if (one === other) {
            return true;
        }

        const environment = this.host.environmentOf(one);
        const folders = this.host.writing().flatMap(({ projectId, own }) => (own !== null && (projectId === one || projectId === other) ? [own] : []));
        const [left, right] = [this.host.files(one), this.host.files(other)];

        return (
            environment !== null &&
            environment === this.host.environmentOf(other) &&
            left !== undefined &&
            right !== undefined &&
            folders.length === 2 &&
            folders.every((folder) => {
                const place = left.insidePathOf(folder);

                return place !== null && place === right.insidePathOf(folder);
            })
        );
    }

    /* Whether a process of a bound project changes a folder of this machine itself, and not a copy of it, nor finds it read-only. */
    writesTo(key: PlaceKey, folder: string): boolean {
        return this.filesOf(key)?.writesTo(folder) ?? false;
    }

    /* Whether a process of a bound project changes only a copy of a folder of this machine. */
    isCopy(key: PlaceKey, folder: string): boolean {
        return this.filesOf(key)?.isCopy(folder) ?? false;
    }

    /* The bound project a path that exists only inside belongs to; null for a path of the machine and one of no project bound now. */
    ownerOf(path: string): string | null {
        const owner = readInsideOnly(path)?.owner;

        return this.host.writing().find(({ projectId }) => insideOwnerOf(projectKey(projectId)) === owner)?.projectId ?? null;
    }

    /* Whether a project of this place still runs in an environment; also while nobody knows which ones do. */
    holds(key: PlaceKey): boolean {
        return this.host.unreadable !== null || this.host.writing().some(({ projectId }) => projectKey(projectId) === key);
    }

    /* Hears the place of a project whose work may run elsewhere now than it did, or can run again. */
    onMove(listener: (key: PlaceKey) => void): () => void {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    }

    moved(key: PlaceKey): void {
        for (const listener of [...this.listeners]) {
            listener(key);
        }
    }

    private filesOf(key: PlaceKey): BoundFiles | undefined {
        const projectId = projectOfKey(key);

        return projectId === null ? undefined : this.host.files(projectId);
    }

    /*
     * The bound project whose folders hold one that can be written inside, which is the environment it is written from. Two
     * projects may share it, so the one the path is in comes first, the nearest when it is in both.
     */
    private projectWriting(written: string, path: string): string | null {
        const depth = ({ own }: WritingProject): number => (own !== null && isWithin(own, path) ? own.length : -1);
        const [nearest] = this.host
            .writing()
            .filter(({ folders }) => folders.includes(written))
            .sort((left, right) => depth(right) - depth(left));

        return nearest?.projectId ?? null;
    }
}
