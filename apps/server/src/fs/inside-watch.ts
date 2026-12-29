import { resolve } from 'node:path';
import { ClientSinks } from '../client-sinks.ts';
import { isUnanswered } from '../disk/fs-error.ts';
import { insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { FsBurst, ProjectFs, Unwatch } from '../disk/project-fs.ts';
import type { WorkPlaces } from '../environments/work-places.ts';
import type { SessionSink } from '../wire.ts';
import { InsideError, judgeFolder, namesOpenBelow, type InsidePlaces } from './inside-place.ts';
import { forgetInsideListings } from './inside-search.ts';

/* One folder a client wants to hear of, from its request until it lets go, whether or not its environment is there. */
interface Wish {
    readonly clientId: string;
    /* The path as the client asked, resolved, which is the root of every event. */
    readonly root: string;
    /* Ends the watch that runs for it; null while none does. */
    stop: Unwatch | null;
    /* Counts the tries to open it, so one that comes back late knows another took over. */
    tries: number;
    /* Whether its project's place moved while the watch still ran, so the next end is followed by a try of its own. */
    moved: boolean;
}

/* Where a wish is watched, and which names below its folder are told of. */
interface Reached {
    fs: ProjectFs;
    isOpen(relative: string): boolean;
}

export interface InsideWatcherDeps {
    places: Pick<InsidePlaces, 'heldPlaceOf'>;
    work: Pick<WorkPlaces, 'onMove'>;
}

/* Whether a watch that could not open may open later without the client asking again. */
function mayComeBack(e: unknown): boolean {
    return isUnanswered(e) || (e instanceof InsideError && e.code === 'environment-not-ready');
}

/*
 * The folders that exist only inside an environment a client is looking at, watched through the project's file guest, which
 * coalesces a burst into one call and names no paths of one too large. Each burst is one `fs.changed`, as for a folder of
 * the machine; the path itself says whose environment it is in, so two of them never meet.
 *
 * What a client wants to hear of outlives the watch: an environment that stops, restarts or is built again ends every watch
 * in it, and each is opened again once its project can be reached (`WorkPlaces.onMove`), judged anew as the request was.
 */
export class InsideWatcher {
    private readonly places: InsideWatcherDeps['places'];
    private readonly sinks = new ClientSinks();
    // Per client, by root.
    private readonly wishes = new Map<string, Map<string, Wish>>();

    constructor({ places, work }: InsideWatcherDeps) {
        this.places = places;
        work.onMove((key) => this.placeMoved(key));
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    /* Settles once changes are told of. It fails with why they are not, and keeps the wish when that may pass by itself. */
    async watch(clientId: string, path: string): Promise<void> {
        const own = this.wishes.get(clientId) ?? new Map<string, Wish>();
        const wish: Wish = { clientId, root: resolve(path), stop: null, tries: 0, moved: false };

        // The one before may be on an earlier file guest, or in a folder that was made anew. Kept before anything is asked, so
        // letting go of it meanwhile takes it away.
        own.get(wish.root)?.stop?.();
        own.set(wish.root, wish);
        this.wishes.set(clientId, own);

        try {
            await this.open(wish);
        } catch (e) {
            if (!mayComeBack(e) && this.isWanted(wish)) {
                own.delete(wish.root);
            }
            throw e;
        }
    }

    /* `path` as the client asked for the watch. It needs no place, since the environment may be gone by now. */
    unwatch(clientId: string, path: string): void {
        const own = this.wishes.get(clientId);
        const root = resolve(path);

        own?.get(root)?.stop?.();
        own?.delete(root);
    }

    detachAll(clientId: string): void {
        for (const wish of this.wishes.get(clientId)?.values() ?? []) {
            wish.stop?.();
        }
        this.wishes.delete(clientId);
    }

    private isWanted(wish: Wish): boolean {
        return this.wishes.get(wish.clientId)?.get(wish.root) === wish;
    }

    /* Whether this try started the watch; another one, or a client that let go, may have come first. */
    private async open(wish: Wish): Promise<boolean> {
        const attempt = ++wish.tries;
        const reached = await this.reach(wish);
        const { fs } = reached;

        if (!this.isWanted(wish) || wish.tries !== attempt) {
            return false;
        }

        wish.stop?.();
        wish.moved = false;

        const stop = fs.watch(
            wish.root,
            { recursive: true },
            {
                onChange: (burst) => {
                    forgetInsideListings(fs.place);
                    this.tell(wish, reached, burst);
                },
                onEnd: () => {
                    if (wish.stop !== stop) {
                        return;
                    }
                    wish.stop = null;
                    forgetInsideListings(fs.place);
                    // What changed since is not known.
                    this.tell(wish, reached, { kind: 'overflow' });
                    if (wish.moved) {
                        void this.reopen(wish);
                    }
                }
            }
        );

        wish.stop = stop;

        return true;
    }

    private async reach({ clientId, root }: Wish): Promise<Reached> {
        const place = await this.places.heldPlaceOf(clientId, root);

        if (place === null) {
            throw new InsideError('bad-path', 'A folder of this machine is not watched through an environment');
        }

        const { real } = await judgeFolder(place, root);

        // One of the machine is told of under its own name only, by the watcher that leaves the machine's own state out.
        if (readInsideOnly(real) === null) {
            throw new InsideError('bad-path', `That is a folder of this machine, which is watched under its own path: ${real}`);
        }

        return { fs: place.fs, isOpen: await namesOpenBelow(place, real) };
    }

    private placeMoved(key: PlaceKey): void {
        const owner = insideOwnerOf(key);

        for (const own of this.wishes.values()) {
            for (const wish of own.values()) {
                if (readInsideOnly(wish.root)?.owner !== owner) {
                    continue;
                }
                if (wish.stop === null) {
                    void this.reopen(wish);
                } else {
                    wish.moved = true;
                }
            }
        }
    }

    /* Tries a kept wish again. While that fails it waits for the next move, and the client reads why from its own requests. */
    private async reopen(wish: Wish): Promise<void> {
        const opened = await this.open(wish).catch(() => false);

        if (opened) {
            this.sinks.to(wish.clientId, { event: 'fs.changed', payload: { root: wish.root, paths: [wish.root] } });
        }
    }

    private tell({ clientId, root }: Wish, { fs: { path: paths }, isOpen }: Reached, burst: FsBurst): void {
        const changed =
            burst.kind === 'paths' ? burst.changes.map(({ path }) => paths.resolve(root, path)).filter((path) => isOpen(paths.relative(root, path))) : [root];

        // Only the machine's own state changed, which is no news of this folder.
        if (changed.length === 0) {
            return;
        }

        const folders = [...new Set(changed.map((path) => (path === root ? root : paths.dirname(path))))].sort();

        this.sinks.to(clientId, {
            event: 'fs.changed',
            payload: { root, paths: folders, ...(burst.kind === 'paths' ? { changedPaths: [...new Set(changed)].sort() } : {}) }
        });
    }
}
