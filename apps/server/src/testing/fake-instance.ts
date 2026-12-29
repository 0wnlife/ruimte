import { hostFs, ProjectFsError, type ProjectFs } from '../disk/project-fs.ts';
import { insideWorktreeRoot, LocationNotReady, locationKey, type InsideLocation, type ProjectFsSource } from '../environments/location.ts';
import { FakeProjectFs } from './fake-project-fs.ts';

/* One run of the file guest over what is inside: once it ended every call fails and no watch of it hears anything. */
function guestOver(inside: FakeProjectFs): { fs: ProjectFs; end(): void } {
    let ended = false;
    const fs = new Proxy(inside, {
        get: (target, name) => {
            const member: unknown = Reflect.get(target, name);
            if (typeof member !== 'function') {
                return member;
            }
            if (name === 'watch') {
                return (root: string, options: { recursive: boolean }, onChange: (paths: string[]) => void) =>
                    target.watch(root, options, (paths) => (ended ? undefined : onChange(paths)));
            }
            return (...args: unknown[]) => (ended ? Promise.reject(new ProjectFsError('ended', 'the file guest ended')) : member.apply(target, args));
        }
    });
    return { fs, end: () => (ended = true) };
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
    private readonly key: string;
    private readonly listeners = new Set<(key: string) => void>();

    constructor(place: InsideLocation) {
        this.key = locationKey(place);
        this.inside = new FakeProjectFs({ key: this.key });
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

    onReadyChange(listener: (key: string) => void): () => void {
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
