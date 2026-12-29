import { posix } from 'node:path';
import { ClientSinks } from '../client-sinks.ts';
import type { FsBurst, Unwatch } from '../disk/project-fs.ts';
import type { SessionSink } from '../wire.ts';
import type { InsidePlace } from './inside-place.ts';
import { forgetInsideListings } from './inside-search.ts';

interface InsideWatch {
    projectId: string;
    root: string;
    stop: Unwatch;
}

/*
 * The folders of projects inside environments a client is looking at, watched through the file guest, which
 * coalesces a burst into one call and names no paths of one too large. Each burst is one `fs.changed` that names the project, so a client never takes
 * a path inside for the same path on the machine.
 */
export class InsideWatcher {
    private readonly sinks = new ClientSinks();
    // Per client, by the project and the root, since `/workspaces/x` in two environments are two folders.
    private readonly watches = new Map<string, Map<string, InsideWatch>>();

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    watch(clientId: string, place: InsidePlace, path: string): void {
        const root = posix.resolve(path);
        const key = `${place.projectId}\0${root}`;
        const own = this.watches.get(clientId) ?? new Map<string, InsideWatch>();

        this.watches.set(clientId, own);

        const watch: InsideWatch = {
            root,
            projectId: place.projectId,
            stop: place.fs.watch(
                root,
                { recursive: true },
                {
                    onChange: (burst) => {
                        forgetInsideListings(place.fs.place);
                        this.tell(clientId, watch, burst);
                    },
                    // What changed since is not known. The client hears so once, and its next request opens a new watch.
                    onEnd: () => {
                        if (own.get(key) === watch) {
                            own.delete(key);
                            forgetInsideListings(place.fs.place);
                            this.tell(clientId, watch, { kind: 'overflow' });
                        }
                    }
                }
            )
        };

        // The one before may be on an earlier file guest, or in a folder that was made anew.
        own.get(key)?.stop();
        own.set(key, watch);
    }

    private tell(clientId: string, { root, projectId }: InsideWatch, burst: FsBurst): void {
        const changed = burst.kind === 'paths' ? burst.changes.map(({ path }) => posix.resolve(root, path)) : [root];
        const folders = [...new Set(changed.map((path) => (path === root ? root : posix.dirname(path))))].sort();

        this.sinks.to(clientId, {
            event: 'fs.changed',
            payload: { root, paths: folders, ...(burst.kind === 'paths' ? { changedPaths: [...new Set(changed)].sort() } : {}), projectId }
        });
    }

    /* Whether there was such a watch to stop. */
    unwatch(clientId: string, projectId: string, path: string): boolean {
        const own = this.watches.get(clientId);
        const key = `${projectId}\0${posix.resolve(path)}`;
        const watch = own?.get(key);

        watch?.stop();
        own?.delete(key);

        return watch !== undefined;
    }

    detachAll(clientId: string): void {
        for (const watch of this.watches.get(clientId)?.values() ?? []) {
            watch.stop();
        }
        this.watches.delete(clientId);
    }
}
