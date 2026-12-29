import { posix } from 'node:path';
import { ClientSinks } from '../client-sinks.ts';
import type { Unwatch } from '../disk/project-fs.ts';
import { MAX_CHANGED_PATHS } from '../disk/shared-watch.ts';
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
 * coalesces a burst into one call. Each burst is one `fs.changed` that names the project, so a client never takes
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

        const stop = place.fs.watch(root, { recursive: true }, (paths) => {
            forgetInsideListings(place.fs.key);

            const changed = paths.map((changedPath) => posix.resolve(root, changedPath));
            const folders = [...new Set(changed.map((changedPath) => (changedPath === root ? root : posix.dirname(changedPath))))].sort();
            const named = changed.length > MAX_CHANGED_PATHS ? undefined : [...new Set(changed)].sort();

            this.sinks.to(clientId, {
                event: 'fs.changed',
                payload: { root, paths: folders, ...(named === undefined ? {} : { changedPaths: named }), projectId: place.projectId }
            });
        });

        // The one before may be on a file guest that ended, which hears nothing any more and does not say so.
        own.get(key)?.stop();
        own.set(key, { projectId: place.projectId, root, stop });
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
