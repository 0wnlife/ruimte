import { isWithin } from '@adecore/utils/path';
import { hostFs } from '../disk/host-fs.ts';
import { startPlaceOf } from '../disk/machine-start.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { realOfNearest } from '../disk/real-path.ts';
import type { BoundFiles } from './bound-files.ts';
import type { InsideLocation } from './location.ts';
import type { Unit } from './units.ts';

/* A bound project with the folders of this machine a process in its environment can write, all by their real paths. */
export interface WritingProject {
    projectId: string;
    // Its own folder, one of `folders`; null while the machine does not know it.
    own: string | null;
    folders: readonly string[];
}

export interface WorkHost {
    /* Why nobody knows which projects are bound; null while that is known. */
    readonly unreadable: string | null;
    unitOf(projectId: string): Unit | null;
    writing(): readonly WritingProject[];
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

    /*
     * Where work in a folder of the machine runs that names no project. Whether it may run here is `disk/machine-start.ts`'s to
     * say; this adds whose environment it then runs in.
     */
    async at(path: string): Promise<FsLookup> {
        if (this.host.unreadable !== null) {
            return { kind: 'not-ready', reason: this.host.unreadable };
        }

        const place = await startPlaceOf(path);

        if (place.kind === 'here') {
            return ON_MACHINE;
        }

        const projectId = place.kind === 'inside' ? this.projectWriting(place.written, await realOfNearest(path)) : null;

        return projectId === null ? { kind: 'not-ready', reason: place.refusal } : await this.of(projectId);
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
