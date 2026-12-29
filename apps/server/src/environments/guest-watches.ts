import { fsErrorOf, type ProjectFsError } from '../disk/fs-error.ts';
import { isInside, type PathFlavor } from '../disk/paths.ts';
import type { FsChange, Unwatch, WatchListener } from '../disk/project-fs.ts';
import { RESULTS } from './guest-frames.ts';
import { GUEST_OP_TIMEOUT_MS, type GuestLink } from './guest-link.ts';

interface Watch {
    root: string;
    listener: WatchListener;
}

/* The watches of one file guest. Each ends for its owner once, also when the guest never started it or ended itself. */
export class GuestWatches {
    private readonly link: GuestLink;
    private readonly watches = new Map<number, Watch>();
    private readonly paths: () => PathFlavor;
    private nextId = 1;

    constructor(link: GuestLink, paths: () => PathFlavor) {
        this.link = link;
        this.paths = paths;
        link.listen({
            onEvent: (event) => {
                switch (event.kind) {
                    case 'watch-changes':
                        this.changed(event.watch, event.changes);
                        break;
                    case 'watch-overflow':
                        this.watches.get(event.watch)?.listener.onChange({ kind: 'overflow' });
                        break;
                    case 'watch-end':
                        this.over(event.watch, event.error);
                        break;
                }
            },
            onEnd: (error) => {
                for (const id of [...this.watches.keys()]) {
                    this.over(id, error);
                }
            }
        });
    }

    watch(root: string, options: { recursive: boolean }, listener: WatchListener): Unwatch {
        const id = this.nextId++;

        this.watches.set(id, { root, listener });
        this.link.call('watch', { id, root, recursive: options.recursive }, RESULTS.nothing).catch((error: unknown) => {
            // One that ran out of time may have started since.
            this.release(id);
            this.over(id, fsErrorOf(error));
        });

        return () => {
            if (this.watches.delete(id)) {
                this.release(id);
            }
        };
    }

    private changed(id: number, changes: FsChange[]): void {
        const watch = this.watches.get(id);

        if (watch === undefined) {
            return;
        }

        const isBelowRoot = changes.every(({ path }) => isInside(this.paths(), watch.root, path));

        // A path from elsewhere says nothing about which path here changed.
        watch.listener.onChange(isBelowRoot ? { kind: 'paths', changes } : { kind: 'overflow' });
    }

    private over(id: number, error: ProjectFsError): void {
        const watch = this.watches.get(id);

        if (watch !== undefined) {
            this.watches.delete(id);
            watch.listener.onEnd(error);
        }
    }

    private release(id: number): void {
        this.link.call('unwatch', { id }, RESULTS.nothing, { timeoutMs: GUEST_OP_TIMEOUT_MS }).catch(() => {
            // A guest that ended took its watch with it.
        });
    }
}
