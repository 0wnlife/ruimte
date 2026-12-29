import { ProjectFsError } from '../disk/fs-error.ts';
import type { FsPlace } from '../disk/fs-place.ts';
import { hostFs } from '../disk/host-fs.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { ProjectFs, WatchListener } from '../disk/project-fs.ts';
import { insideWorktreeRoot, LocationNotReady, locationKey, type InsideLocation, type ProjectFsSource } from '../environments/location.ts';
import { FakeProjectFs } from './fake-project-fs.ts';

/* Where the files of an instance lie. */
export function placeInside(location: InsideLocation, life = 1): FsPlace {
    return { kind: 'environment', id: locationKey(location), life };
}

/* One run of the file guest over what is inside: once it ended every call fails, and each watch of it was told so. */
function guestOver(inside: FakeProjectFs): { fs: ProjectFs; end(): void } {
    const reason = (): ProjectFsError => new ProjectFsError('ended', 'the file guest ended');
    const watches = new Map<WatchListener, () => void>();
    let ended = false;
    const fs = new Proxy(inside, {
        get: (target, name) => {
            const member: unknown = Reflect.get(target, name);
            if (typeof member !== 'function') {
                return member;
            }
            if (name === 'watch') {
                return (root: string, options: { recursive: boolean }, listener: WatchListener) => {
                    const stop = target.watch(root, options, listener);

                    watches.set(listener, stop);

                    return () => {
                        watches.delete(listener);
                        stop();
                    };
                };
            }
            return (...args: unknown[]) => (ended ? Promise.reject(reason()) : member.apply(target, args));
        }
    });
    return {
        fs,
        end: () => {
            ended = true;
            for (const [listener, stop] of [...watches]) {
                watches.delete(listener);
                stop();
                listener.onEnd(reason());
            }
        }
    };
}

/*
 * One instance of an environment whose readiness a test turns, and whose guest is a file system in memory, as the
 * environments hand one to the project store.
 */
export class FakeInstance implements ProjectFsSource {
    ready = true;
    readonly admitted: string[] = [];
    readonly prepared: string[] = [];
    readonly inside: FakeProjectFs;
    private guest: { fs: ProjectFs; end(): void };
    private readonly key: PlaceKey;
    private readonly listeners = new Set<(key: PlaceKey) => void>();

    constructor(place: InsideLocation) {
        this.key = locationKey(place);
        this.inside = new FakeProjectFs({ place: placeInside(place) });
        this.guest = guestOver(this.inside);
    }

    fsAt(location: InsideLocation | null) {
        if (location === null) {
            return hostFs;
        }
        if (!this.ready || locationKey(location) !== this.key) {
            throw new LocationNotReady('it is stopped');
        }
        return this.guest.fs;
    }

    async admit(location: InsideLocation, path: string): Promise<void> {
        this.fsAt(location);
        this.admitted.push(path);
    }

    prepareAt(location: InsideLocation): void {
        this.prepared.push(locationKey(location));
    }

    readyAt(location: InsideLocation): boolean {
        return this.ready && locationKey(location) === this.key;
    }

    readonly worktreeRootOf = (_place: string, path: string): string => insideWorktreeRoot(path);

    onReadyChange(listener: (key: PlaceKey) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /* The instance stops and runs again, with a guest of its own. */
    stop(): void {
        this.guest.end();
        this.turn(false);
    }

    start(): void {
        this.guest = guestOver(this.inside);
        this.turn(true);
    }

    turn(ready: boolean): void {
        this.ready = ready;
        for (const listener of this.listeners) {
            listener(this.key);
        }
    }
}
