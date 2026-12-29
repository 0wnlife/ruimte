/* The id of a guest starts with this, so it never meets that of an auxiliary window. */
const GUEST = 'main-canvas-';
const LOCK = 'ruimte-guest-';

const open = new Set<string>();

function pageLocks(): LockManager | null {
    return typeof navigator === 'undefined' ? null : ((navigator.locks as LockManager | undefined) ?? null);
}

/*
 * The id a guest on a main canvas keeps its own state in this browser under, beside that of the window that has the
 * project. A lock holds it, which the browser lets go with the page, so a guest of a window that crashed does not count
 * as open for ever.
 */
export function openGuestId(locks: Pick<LockManager, 'request'> | null = pageLocks()): { id: string; close(): void } {
    const id = `${GUEST}${crypto.randomUUID()}`;
    const { promise, resolve } = Promise.withResolvers<void>();
    open.add(id);
    void locks?.request(`${LOCK}${id}`, () => promise).catch((e: unknown) => console.warn('A guest on the main canvas was not held', e));

    return {
        id,
        close: () => {
            open.delete(id);
            resolve();
        }
    };
}

/* The guests that are open, in this window or another. A page without locks knows only its own. */
export async function openGuestIds(locks: Pick<LockManager, 'query'> | null = pageLocks()): Promise<string[]> {
    const { held = [] } = (await locks?.query()) ?? {};
    const elsewhere = held.flatMap(({ name }) => (name?.startsWith(LOCK) ? [name.slice(LOCK.length)] : []));

    return [...new Set([...open, ...elsewhere])];
}
