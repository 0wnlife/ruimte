import { resolve } from 'node:path';
import { ClientSinks } from '../client-sinks.ts';
import type { FsBurst, ProjectFs, Unwatch } from '../disk/project-fs.ts';
import type { SessionSink } from '../wire.ts';
import type { InsidePlace } from './inside-place.ts';
import { forgetInsideListings } from './inside-search.ts';

interface InsideWatch {
    root: string;
    paths: ProjectFs['path'];
    stop: Unwatch;
}

/*
 * The folders that exist only inside an environment a client is looking at, watched through the project's file guest, which
 * coalesces a burst into one call and names no paths of one too large. Each burst is one `fs.changed`, as for a folder of
 * the machine; the path itself says whose environment it is in, so two of them never meet.
 */
export class InsideWatcher {
    private readonly sinks = new ClientSinks();
    // Per client, by the path that is watched, resolved.
    private readonly watches = new Map<string, Map<string, InsideWatch>>();

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    watch(clientId: string, { fs }: Pick<InsidePlace, 'fs'>, path: string): void {
        const root = fs.path.resolve(path);
        const own = this.watches.get(clientId) ?? new Map<string, InsideWatch>();

        this.watches.set(clientId, own);

        const watch: InsideWatch = {
            root,
            paths: fs.path,
            stop: fs.watch(
                root,
                { recursive: true },
                {
                    onChange: (burst) => {
                        forgetInsideListings(fs.place);
                        this.tell(clientId, watch, burst);
                    },
                    // What changed since is not known. The client hears so once, and its next request opens a new watch.
                    onEnd: () => {
                        if (own.get(root) === watch) {
                            own.delete(root);
                            forgetInsideListings(fs.place);
                            this.tell(clientId, watch, { kind: 'overflow' });
                        }
                    }
                }
            )
        };

        // The one before may be on an earlier file guest, or in a folder that was made anew.
        own.get(root)?.stop();
        own.set(root, watch);
    }

    private tell(clientId: string, { root, paths }: InsideWatch, burst: FsBurst): void {
        const changed = burst.kind === 'paths' ? burst.changes.map(({ path }) => paths.resolve(root, path)) : [root];
        const folders = [...new Set(changed.map((path) => (path === root ? root : paths.dirname(path))))].sort();

        this.sinks.to(clientId, {
            event: 'fs.changed',
            payload: { root, paths: folders, ...(burst.kind === 'paths' ? { changedPaths: [...new Set(changed)].sort() } : {}) }
        });
    }

    /* `path` as the client asked for the watch. It needs no place, since the environment may be gone by now. */
    unwatch(clientId: string, path: string): void {
        const own = this.watches.get(clientId);
        const root = resolve(path);

        own?.get(root)?.stop();
        own?.delete(root);
    }

    detachAll(clientId: string): void {
        for (const watch of this.watches.get(clientId)?.values() ?? []) {
            watch.stop();
        }
        this.watches.delete(clientId);
    }
}
