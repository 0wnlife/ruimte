import { placeInFront, placeOf, placesHolding, projectIdIn, stillHolds } from '@/state/places';
import type { WorkspaceStores } from '@/state/workspace-stores';

/* A call that names no project while the extension is at work in more than the one in front, so it could land in the wrong one. */
export class UnclearProject extends Error {}

/* A call that names a project this window does not have open, now or no longer. */
export class ClosedProject extends Error {}

/*
 * The projects one extension is at work in. What it imports from the API knows nothing of the node or view that calls it,
 * so a call after an await may come from a canvas of another project than the one a person is on by then. Such a call only
 * goes to the project in front while that is the only project the extension can be calling from.
 */
export class ExtensionPlaces {
    // Kept after a surface left the screen, since what it started may still be running, for as long as its project is here.
    private drawn: { place: WorkspaceStores; projectId: string | null }[] = [];
    private readonly running = new Map<WorkspaceStores, number>();
    private calling: WorkspaceStores | null = null;
    // By the event itself, so nothing has to be put back once its handlers ran.
    private readonly pressed = new WeakMap<Event, WorkspaceStores>();

    drewIn(place: WorkspaceStores): void {
        const projectId = projectIdIn(place);

        this.drawn = this.drawn.filter((each) => stillHolds(each.place, each.projectId));

        if (!this.drawn.some((each) => each.place === place)) {
            this.drawn.push({ place, projectId });
        }
    }

    /*
     * A press on a surface of the extension in one project: a call its handler makes before its first await means that
     * project, also where the press itself did not bring it to the front.
     */
    pressedIn(place: WorkspaceStores, event: Event): void {
        this.pressed.set(event, place);
    }

    /* Runs what a person started in one project: until its first await a call of it means that project, whatever is in front. */
    runIn<Result>(place: WorkspaceStores, work: () => Result): Result {
        const before = this.calling;
        const release = this.hold(place);
        let result: Result;

        this.calling = place;

        try {
            result = work();
        } catch (e) {
            release();

            throw e;
        } finally {
            this.calling = before;
        }

        if (result instanceof Promise) {
            void result.then(release, release);
        } else {
            release();
        }

        return result;
    }

    /* The project of a call that names none. */
    current(): WorkspaceStores {
        if (this.calling !== null) {
            return this.calling;
        }

        // The one way to ask which event is being handled right now, from code that was handed none.
        const { event } = window;
        const pressed = event === undefined ? undefined : this.pressed.get(event);

        if (pressed !== undefined) {
            return pressed;
        }

        const front = placeInFront();
        const elsewhere = this.drawn.some((each) => each.place !== front && stillHolds(each.place, each.projectId));

        if (elsewhere || [...this.running.keys()].some((place) => place !== front)) {
            throw new UnclearProject('This extension is at work in more than one project; name the one it means with forProject');
        }

        return front;
    }

    /* The project of a call that names nodes or views: the one that holds them all, else the project a call without them means. */
    holding(ids: readonly string[]): WorkspaceStores {
        const holders = ids.length === 0 ? [] : placesHolding(ids);
        const [holder] = holders;

        return holder !== undefined && holders.length === 1 ? holder : this.current();
    }

    private hold(place: WorkspaceStores): () => void {
        this.running.set(place, (this.running.get(place) ?? 0) + 1);

        return () => {
            const left = (this.running.get(place) ?? 1) - 1;

            if (left === 0) {
                this.running.delete(place);
            } else {
                this.running.set(place, left);
            }
        };
    }
}

/* The project a call names, or null when it names none. Throws for one that is not open here, rather than work in another. */
export function namedPlace({ project }: { project?: { id?: unknown } | undefined }): WorkspaceStores | null {
    // A window without a project says so with an empty id.
    if (typeof project?.id !== 'string' || project.id === '') {
        return null;
    }

    const place = placeOf(project.id);

    if (place === null) {
        throw new ClosedProject('That project is not open in this window');
    }

    return place;
}

/* The project a slot, a menu or a template was opened in, which its context names; one started from the window itself names none. */
export function placeOfContext(context: object): WorkspaceStores {
    const named = namedPlace(context);

    return named === null ? placeInFront() : named;
}
