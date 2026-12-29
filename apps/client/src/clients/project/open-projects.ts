/* The id of a guest starts with this, so it never meets that of an auxiliary window. */
const GUEST = 'main-canvas-';
const GUEST_LOCK = 'ruimte-guest-';
const WINDOW_LOCK = 'ruimte-window-';

/* What this page holds, one entry per hold: a window that opens its project again may still be letting go of it. */
const holds = new Set<{ name: string }>();

function pageLocks(): LockManager | null {
    return typeof navigator === 'undefined' ? null : ((navigator.locks as LockManager | undefined) ?? null);
}

/*
 * Tells every window of this browser that something is open, until the answer is called. A lock says it, which the browser
 * lets go with the page, so what a window that crashed had open does not count for ever. Shared, since the windows beside
 * the one that has a project have it open as well.
 */
function hold(name: string, locks: Pick<LockManager, 'request'> | null): () => void {
    const held = { name };
    const { promise, resolve } = Promise.withResolvers<void>();
    holds.add(held);
    void locks?.request(name, { mode: 'shared' }, () => promise).catch((e: unknown) => console.warn('An open project was not held', e));

    return () => {
        holds.delete(held);
        resolve();
    };
}

/* The id a guest on a main canvas keeps its own state in this browser under, beside that of the window that has the project. */
export function openGuestId(locks: Pick<LockManager, 'request'> | null = pageLocks()): { id: string; close(): void } {
    const id = `${GUEST}${crypto.randomUUID()}`;

    return { id, close: hold(`${GUEST_LOCK}${id}`, locks) };
}

/* Says that this window has a project as its own, by its `endpointKey`. */
export function holdWindowProject(project: string, locks: Pick<LockManager, 'request'> | null = pageLocks()): () => void {
    return hold(`${WINDOW_LOCK}${project}`, locks);
}

export interface OpenProjects {
    /* The guests that are open, by their id. */
    guests: readonly string[];
    /* The projects a window has as its own, by their `endpointKey`. */
    windows: readonly string[];
}

/* What is open in this window or another. A page without locks knows only its own. */
export async function openProjects(locks: Pick<LockManager, 'query'> | null = pageLocks()): Promise<OpenProjects> {
    const { held = [] } = (await locks?.query()) ?? {};
    const names = new Set([...[...holds].map(({ name }) => name), ...held.flatMap(({ name }) => name ?? [])]);
    const after = (prefix: string): string[] => [...names].flatMap((name) => (name.startsWith(prefix) ? [name.slice(prefix.length)] : []));

    return { guests: after(GUEST_LOCK), windows: after(WINDOW_LOCK) };
}
