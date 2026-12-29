import { bestEffort } from '../best-effort.ts';
import { hostFs } from '../disk/host-fs.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { FsLookup, ProjectFs } from '../disk/project-fs.ts';
import { browseInside, type BrowsedFolder } from './browse.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { InstanceFiles, InstanceGuests } from './instance-files.ts';
import { LocationNotReady, type InsideLocation, type ProjectFsSource, type WorktreeRootOf } from './location.ts';
import type { Placement } from './placement.ts';
import type { ReadySignal } from './ready-signal.ts';
import type { InsideWorktreeRoots } from './worktree-roots.ts';

/* An instance that is ready: how a program gets in, and its files. */
export interface ReadyInstance {
    readonly placement: Placement;
    readonly files: InstanceFiles;
}

/* What the files of projects inside need of the environments, which alone make an instance ready. */
export interface InstanceHost {
    readonly ready: ReadySignal;
    locationOf(projectId: string): InsideLocation | null;
    /* The instance as it is now, or why it is not ready. */
    instanceAt(location: InsideLocation): ReadyInstance | { notReady: string };
    /* Asks the instance's provider and makes it ready when it runs; never starts one. */
    refreshAt(location: InsideLocation): Promise<unknown>;
}

/* The files of the projects of this machine, each where it lives: here, or through the file guest of its instance. */
export class LocatedFiles implements ProjectFsSource {
    readonly worktreeRootOf: WorktreeRootOf;
    private readonly host: InstanceHost;
    private readonly guests: InstanceGuests;
    private readonly runner: InsideRunner;

    constructor(host: InstanceHost, guests: InstanceGuests, runner: InsideRunner, worktreeRoots: InsideWorktreeRoots) {
        this.host = host;
        this.guests = guests;
        this.runner = runner;
        this.worktreeRootOf = worktreeRoots.rootOf;
    }

    /* The file system of a project: the machine's for a folder here, its instance's file guest for one inside. */
    fsFor(projectId: string): ProjectFs {
        return this.fsAt(this.host.locationOf(projectId));
    }

    fsAt(location: InsideLocation | null): ProjectFs {
        return location === null ? hostFs : this.instanceNow(location).files.fs;
    }

    /* `fsAt` for a caller that answers with the reason instead of failing. */
    lookupAt(location: InsideLocation | null): FsLookup {
        if (location === null) {
            return { kind: 'ready', fs: hostFs };
        }

        const instance = this.host.instanceAt(location);

        return 'notReady' in instance ? { kind: 'not-ready', reason: instance.notReady } : { kind: 'ready', fs: instance.files.fs };
    }

    readyAt(location: InsideLocation): boolean {
        return !('notReady' in this.host.instanceAt(location));
    }

    prepareAt(location: InsideLocation): void {
        if (!this.readyAt(location)) {
            void bestEffort(`Making ${location.instance} of ${location.environment} ready`, this.host.refreshAt(location));
        }
    }

    onReadyChange(listener: (key: PlaceKey) => void): () => void {
        return this.host.ready.onReadyChange(listener);
    }

    async admit(location: InsideLocation, path: string): Promise<void> {
        const { placement, files } = await this.instanceOnceReady(location);

        await this.guests.admit(files, placement, path);
    }

    /* The folders inside an instance, for a person picking where a project lives. */
    async browse(location: InsideLocation, path: string): Promise<BrowsedFolder> {
        return await browseInside(this.runner, (await this.instanceOnceReady(location)).placement, path);
    }

    /* Making a running instance ready is not starting it: a project opens there as soon as the provider says it runs. */
    private async instanceOnceReady(location: InsideLocation): Promise<ReadyInstance> {
        if (!this.readyAt(location)) {
            await this.host.refreshAt(location);
        }

        return this.instanceNow(location);
    }

    private instanceNow(location: InsideLocation): ReadyInstance {
        const instance = this.host.instanceAt(location);

        if ('notReady' in instance) {
            throw new LocationNotReady(instance.notReady);
        }

        return instance;
    }
}
