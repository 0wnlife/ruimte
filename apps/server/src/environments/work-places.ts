import { hostFs } from '../disk/host-fs.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { realOfNearest, realOrSelf } from '../disk/real-path.ts';
import { isWithin } from './boot.ts';
import type { BoundFiles } from './bound-files.ts';
import type { InsideLocation } from './location.ts';
import { repositoryFolderOf } from './repository-folder.ts';
import type { Unit } from './units.ts';

/* A project whose folder is on the machine: that folder, and the checkouts outside it a person added to the project. */
export interface MachineProject {
    projectId: string;
    folder: string;
    added: readonly string[];
}

export interface WorkHost {
    /* Why nobody knows which projects are bound; null while that is known. */
    readonly unreadable: string | null;
    hasBound(): boolean;
    unitOf(projectId: string): Unit | null;
    projects(): readonly MachineProject[];
    /* The files of the instance a project lives in. */
    lookupAt(location: InsideLocation): FsLookup;
    /* The files of a bound project whose environment is ready. */
    boundFiles(key: PlaceKey): BoundFiles | undefined;
    notReady(unit: Unit): string;
    /* Settles once nothing about the unit is being asked or prepared. */
    settled(key: PlaceKey): Promise<unknown>;
}

const ON_MACHINE: FsLookup = { kind: 'ready', fs: hostFs };

/*
 * Where the work of a project runs, which is every command Ruimte runs for it: on the machine, inside the instance it lives
 * in, or inside the environment its folder is bound to. The one place that decides it; whatever cannot be told, or is not
 * ready, comes with the reason and never as the machine instead. A project's own files (`LocatedFiles`) are another matter:
 * those of a bound project are the machine's.
 */
export class WorkPlaces {
    private readonly host: WorkHost;
    private readonly listeners = new Set<(key: PlaceKey) => void>();

    constructor(host: WorkHost) {
        this.host = host;
    }

    /* Where a project's work runs, from what is known now. */
    now(projectId: string): FsLookup {
        const unit = this.host.unitOf(projectId);

        if (unit?.kind === 'instance') {
            return this.host.lookupAt(unit.location);
        }
        if (this.host.unreadable !== null) {
            return { kind: 'not-ready', reason: this.host.unreadable };
        }
        if (unit === null) {
            return ON_MACHINE;
        }

        return this.host.boundFiles(unit.key)?.lookup() ?? { kind: 'not-ready', reason: this.host.notReady(unit) };
    }

    /* The same for a caller that can wait for an environment that is just being made ready. It never starts one. */
    async of(projectId: string): Promise<FsLookup> {
        const unit = this.host.unitOf(projectId);

        if (unit?.kind === 'bound') {
            await this.host.settled(unit.key);
            await this.host.boundFiles(unit.key)?.whenSettled();
        }

        return this.now(projectId);
    }

    /* Where work in a folder of the machine runs that names no project. */
    async at(path: string): Promise<FsLookup> {
        if (this.host.unreadable !== null) {
            return { kind: 'not-ready', reason: this.host.unreadable };
        }
        if (!this.host.hasBound()) {
            return ON_MACHINE;
        }

        const found = await this.projectAt(path);

        return found.kind === 'lost' ? { kind: 'not-ready', reason: found.reason } : found.projectId === null ? ON_MACHINE : await this.of(found.projectId);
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

    /*
     * The project a folder belongs to: the one whose folder holds it, the nearest when several do. A folder in none is a
     * worktree or the top of a repository, and belongs to the bound project of that repository, since its programs inside
     * can write what git runs there.
     */
    private async projectAt(path: string): Promise<{ kind: 'found'; projectId: string | null } | { kind: 'lost'; reason: string }> {
        const real = await realOfNearest(path);
        const folders = await Promise.all(
            this.host
                .projects()
                .flatMap(({ projectId, folder, added }) => [folder, ...added].map(async (each) => ({ projectId, folder: await realOrSelf(each) })))
        );
        const [nearest] = folders
            .filter(({ folder }) => isWithin(folder, real))
            // An added folder may be of two projects; one that runs inside is the safe answer.
            .sort((left, right) => right.folder.length - left.folder.length || Number(this.isBound(right.projectId)) - Number(this.isBound(left.projectId)));

        if (nearest !== undefined) {
            return { kind: 'found', projectId: nearest.projectId };
        }

        const bound = folders.filter(({ projectId }) => this.isBound(projectId));
        const repository = await repositoryFolderOf(real);

        if (repository.kind === 'elsewhere') {
            return await this.madeInside(repository, bound);
        }
        if (repository.kind === 'here') {
            for (const { projectId, folder } of bound) {
                const own = await repositoryFolderOf(folder);

                if (isWithin(folder, repository.folder) || (own.kind === 'here' && isWithin(own.folder, repository.folder))) {
                    return { kind: 'found', projectId };
                }
            }
        }

        return { kind: 'found', projectId: null };
    }

    /* A worktree git made inside, which names its repository by the path there. */
    private async madeInside(
        { checkout, gitDir }: { checkout: string; gitDir: string },
        bound: readonly { projectId: string; folder: string }[]
    ): Promise<{ kind: 'found'; projectId: string } | { kind: 'lost'; reason: string }> {
        for (const { projectId, folder } of bound) {
            const lookup = await this.of(projectId);

            if (lookup.kind === 'not-ready') {
                continue;
            }

            const named = await realOfNearest(lookup.fs.fromProgram(gitDir));
            const own = await repositoryFolderOf(folder);

            if (isWithin(folder, named) || (own.kind === 'here' && isWithin(own.folder, named))) {
                return { kind: 'found', projectId };
            }
        }

        return { kind: 'lost', reason: `The repository of ${checkout} is at ${gitDir}, which is not on this machine. Start the environment it was made in.` };
    }

    private isBound(projectId: string): boolean {
        return this.host.unitOf(projectId)?.kind === 'bound';
    }
}
